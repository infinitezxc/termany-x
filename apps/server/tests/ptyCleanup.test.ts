import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { spawn } from "node-pty";

function descriptors() {
  const listing = execFileSync("/usr/sbin/lsof", ["-nP", "-p", String(process.pid)], {
    encoding: "utf8",
  });
  return {
    masters: listing.match(/\/dev\/ptmx$/gm)?.length ?? 0,
    revoked: listing.match(/\(revoked\)/g)?.length ?? 0,
    queues: listing.match(/\bKQUEUE\b/g)?.length ?? 0,
  };
}

async function runShell() {
  const term = spawn("/bin/sh", ["-c", "exit 0"]);
  term.onData(() => {});
  const status = await new Promise<number>((resolve) => {
    term.onExit(({ exitCode }) => resolve(exitCode));
  });
  assert.equal(status, 0);
}

test("100 macOS PTY exits release masters, revoked descriptors and kqueues", {
  skip: process.platform !== "darwin",
  timeout: 60_000,
}, async () => {
  await runShell(); // initialise the native addon and Node event loop
  const baseline = descriptors();
  for (let i = 0; i < 100; i++) await runShell();
  assert.deepEqual(descriptors(), baseline);
});
