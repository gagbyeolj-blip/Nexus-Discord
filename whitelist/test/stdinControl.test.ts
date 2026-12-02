import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { watchStdinShutdown } from "../src/stdinControl.ts";
import { createLogger } from "../src/logger.ts";

const tick = () => new Promise((r) => setTimeout(r, 20));

function setup() {
  const input = new PassThrough();
  const lines: Array<Record<string, string>> = [];
  const logger = createLogger((l) => lines.push(JSON.parse(l)));
  let calls = 0;
  const unwatch = watchStdinShutdown(input, () => calls++, logger);
  return { input, lines, calls: () => calls, unwatch };
}

describe("stdin shutdown line (process manager stop on Windows)", () => {
  it("one \"shutdown\" line stops the bot exactly once (CRLF, spaces and split chunks accepted)", async () => {
    const s = setup();
    s.input.write("shut");
    await tick();
    assert.equal(s.calls(), 0);
    s.input.write("down  \r\n");
    await tick();
    assert.equal(s.calls(), 1);
    s.input.write("shutdown\n");
    await tick();
    assert.equal(s.calls(), 1);
  });

  it("other lines are ignored and their text is not logged", async () => {
    const s = setup();
    s.input.write("stop\nSHUTDOWN\nshutdown now\nsecret-looking-text\n");
    await tick();
    assert.equal(s.calls(), 0);
    assert.equal(s.lines.filter((l) => l.msg === "stdin: unknown line ignored").length, 4);
    assert.ok(!JSON.stringify(s.lines).includes("secret-looking-text"));
  });

  it("end of input does not stop the bot", async () => {
    const s = setup();
    s.input.end();
    await tick();
    assert.equal(s.calls(), 0);
    assert.ok(s.lines.some((l) => l.level === "info" && (l.msg ?? "").startsWith("stdin closed")));
  });

  it("a stdin error does not stop the bot", async () => {
    const s = setup();
    s.input.destroy(new Error("EPIPE"));
    await tick();
    assert.equal(s.calls(), 0);
    assert.ok(s.lines.some((l) => (l.msg ?? "").startsWith("stdin error ignored")));
  });

  it("real process: survives a closed stdin, exits 0 on a \"shutdown\" line over a pipe", async () => {
    const script = fileURLToPath(new URL("./fixtures/stdin-child.ts", import.meta.url));
    // 1) stdin closed at once: still alive after 700 ms
    const a = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "inherit"] });
    a.stdin.end();
    const aliveAfterEof = await new Promise<boolean>((r) => {
      const t = setTimeout(() => r(true), 700);
      a.once("exit", () => {
        clearTimeout(t);
        r(false);
      });
    });
    a.kill();
    assert.equal(aliveAfterEof, true);
    // 2) shutdown line: exit code 0 via the stop path
    const b = spawn(process.execPath, [script, "--sentinel-session=00000000-0000-0000-0000-000000000000"], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    b.stdout.on("data", (d) => (out += d));
    await new Promise((r) => setTimeout(r, 300));
    b.stdin.write("shutdown\r\n");
    const code = await new Promise<number | null>((r) => b.once("exit", (c) => r(c)));
    assert.equal(code, 0);
    assert.match(out, /"signal":"STDIN"/);
  });
});
