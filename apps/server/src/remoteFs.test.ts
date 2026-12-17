import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn as spawnPty } from "node-pty";
import { execFileSync, spawn } from "node:child_process";
import { deleteRemoteAgentSession, listRemoteAgentSessions, remoteAgentSessionsById } from "./agentSessions.js";
import { gitDiffs, gitOverview, withGitHost } from "./git.js";
import {
  parseRemoteListing,
  remoteGitHost,
  remoteList,
  remoteCreate,
  remoteDelete,
  remoteListSession,
  remoteRead,
  remoteRename,
  remoteMoveFile,
  remoteSh,
  remoteStream,
  remoteWrite,
  remoteUpload,
  remoteWatch,
  remoteWatchDirs,
} from "./remoteFs.js";
import { acquireChannel, remoteShCommand, type ChannelSlot } from "./remoteCommand.js";

/** A stand-in `ssh` on PATH that runs the remote command line with /bin/sh. */
function withFakeSsh(fn: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "termany-remotefs-"));
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "ssh"), '#!/bin/sh\nfor a; do last=$a; done\nexec /bin/sh -c "$last"\n', {
      mode: 0o755,
    });
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.HOME = root;
    try {
      await fn(root);
    } finally {
      process.env.PATH = saved.PATH;
      process.env.HOME = saved.HOME;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

/** Run a remote command line the way sshd does: in its own session. */
function runDetached(command: string): Promise<{ stdout: string; code: number | null; signal: string | null; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("close", (code, signal) => resolve({ stdout, code, signal, ms: Date.now() - started }));
  });
}

test("remote commands end on the host at their deadline", async () => {
  // A command whose local ssh client was killed must not hold an sshd session.
  const stuck = await runDetached(remoteShCommand("sleep 30", [], 1000));
  assert.equal(stuck.signal, "SIGKILL");
  assert.ok(stuck.ms < 5000, `took ${stuck.ms} ms`);
  // A quick one keeps its output and status, and the watchdog doesn't hold it open.
  const quick = await runDetached(remoteShCommand('echo "[$1]"; exit 3', ["a b"], 15_000));
  assert.deepEqual([quick.stdout, quick.code], ["[a b]\n", 3]);
  assert.ok(quick.ms < 900, `took ${quick.ms} ms`);
  assert.ok(!remoteShCommand("true", [], 1000).includes("!"), "csh would history-expand !");
});

test("a command with its own timeout gives up while still queued for a channel", async () => {
  // Never reaches ssh: every channel on this connection stays taken.
  const conn = ["-o", "ControlPath=/nonexistent", "termany-queue-test"];
  const held: ChannelSlot[] = [];
  for (let i = 0; i < 8; i++) held.push(await acquireChannel(conn));
  try {
    const started = Date.now();
    await assert.rejects(remoteSh(conn, "true", [], { timeoutMs: 150 }));
    assert.ok(Date.now() - started < 1000, "rejected at its deadline, not when a channel freed");
    // It left the queue: a freed channel goes to the next request.
    held.pop()!.release();
    const next = await acquireChannel(conn);
    next.release();
  } finally {
    held.forEach((slot) => slot.release());
  }
});

test("parses GNU and BSD stat listings", () => {
  const listing = parseRemoteListing(
    [
      "/home/dev",
      "directory/4096/1700000000/.",
      "directory/4096/1700000000/..",
      "regular file/12/1700000001/b.txt",
      "Directory/64/1700000002/src",
      "Regular File/3/1700000003/name with spaces",
      "garbage line",
      "",
    ].join("\n"),
  );
  assert.equal(listing.path, "/home/dev");
  assert.equal(listing.parent, "/home");
  assert.deepEqual(listing.entries, [
    { name: "src", isDir: true, size: 64, mtimeMs: 1700000002000 },
    { name: "b.txt", isDir: false, size: 12, mtimeMs: 1700000001000 },
    { name: "name with spaces", isDir: false, size: 3, mtimeMs: 1700000003000 },
  ]);
  assert.equal(parseRemoteListing("/\n").parent, null);
});

test(
  "lists, reads, streams and writes through the remote shell",
  withFakeSsh(async (root) => {
    const dir = path.join(root, "it's a dir");
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    writeFileSync(path.join(dir, "hello.txt"), "hello world");
    writeFileSync(path.join(dir, ".hidden"), "x");
    symlinkSync(path.join(dir, "missing"), path.join(dir, "broken"));

    // `pwd` is logical, so compare physical paths (macOS tmp is under a symlink).
    const same = (a: string, b: string) => assert.equal(realpathSync(a), realpathSync(b));
    const listing = await remoteList([], "~/it's a dir");
    same(listing.path, dir);
    // BSD stat still lists a broken symlink (as the link itself); GNU skips it.
    assert.deepEqual(
      listing.entries.filter((e) => e.name !== "broken").map((e) => [e.name, e.isDir, e.isDir ? 0 : e.size]),
      [
        ["sub", true, 0],
        [".hidden", false, 1],
        ["hello.txt", false, 11],
      ],
    );
    assert.ok(listing.entries.every((e) => e.mtimeMs > 0));

    // No live interactive shell here, so the fallback directory wins, then $HOME.
    same((await remoteListSession([], dir)).path, dir);
    same((await remoteListSession([], "")).path, root);
    same((await remoteListSession([], path.join(root, "gone"))).path, root);

    await assert.rejects(remoteList([], path.join(root, "gone")), /can't cd|No such file|not found/i);

    const file = path.join(dir, "hello.txt");
    assert.deepEqual(await remoteRead([], file, 5), { size: 11, content: Buffer.from("hello") });
    await assert.rejects(remoteRead([], dir, 5), /not a file/);

    const whole = await remoteStream([], file, 0);
    assert.equal(whole.size, 11);
    assert.equal(await readAll(whole.body), "hello world");
    const part = await remoteStream([], file, 6, 3);
    assert.equal(await readAll(part.body), "wor");

    await remoteWrite([], file, "it's new\n");
    assert.equal(readFileSync(file, "utf8"), "it's new\n");
  }),
);

test(
  "creates, renames without overwriting, and deletes files and folders",
  withFakeSsh(async (root) => {
    const file = path.join(root, "it's a file.txt");
    writeFileSync(file, "hi");
    writeFileSync(path.join(root, "taken.txt"), "keep");
    mkdirSync(path.join(root, "dir", "nested"), { recursive: true });
    writeFileSync(path.join(root, "dir", "nested", "x"), "x");
    symlinkSync(path.join(root, "dir"), path.join(root, "link"));

    await assert.rejects(remoteRename([], file, "taken.txt"), /taken\.txt already exists/);
    await assert.rejects(remoteRename([], file, "dir"), /dir already exists/);
    await remoteRename([], file, "renamed $(x).txt");
    assert.equal(readFileSync(path.join(root, "renamed $(x).txt"), "utf8"), "hi");
    await assert.rejects(remoteRename([], file, "again.txt"), /no such file/);

    // A symlink goes, but what it points at stays.
    await remoteDelete([], path.join(root, "link"));
    assert.equal(existsSync(path.join(root, "link")), false);
    assert.equal(existsSync(path.join(root, "dir", "nested", "x")), true);

    await remoteCreate([], "~", "new $(x).txt", "file");
    assert.equal(readFileSync(path.join(root, "new $(x).txt"), "utf8"), "");
    await assert.rejects(remoteCreate([], root, "taken.txt", "file"), /taken\.txt already exists/);
    await assert.rejects(remoteCreate([], root, "taken.txt", "folder"), /taken\.txt already exists/);
    await remoteCreate([], path.join(root, "dir"), "made", "folder");
    assert.equal(statSync(path.join(root, "dir", "made")).isDirectory(), true);
    await assert.rejects(remoteCreate([], path.join(root, "missing"), "x", "file"), /not a directory/);

    await remoteDelete([], "~/dir");
    assert.equal(existsSync(path.join(root, "dir")), false);
    await assert.rejects(remoteDelete([], path.join(root, "dir")), /no such file/);
  }),
);

test(
  "session listing follows the interactive shell's live cwd",
  withFakeSsh(async (root) => {
    // The fake ssh execs sh straight from this process, so a pty child of this
    // process is its tty-holding sibling — the same shape as sshd's children.
    const dir = path.join(root, "live");
    mkdirSync(dir);
    const shell = spawnPty("/bin/sh", [], { cwd: dir, env: { PATH: process.env.PATH ?? "" } });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(realpathSync((await remoteListSession([], root)).path), realpathSync(dir));
    } finally {
      shell.kill();
    }
  }),
);

test(
  "git overview and diffs run through the remote host",
  withFakeSsh(async (root) => {
    const repo = path.join(root, "repo");
    mkdirSync(repo);
    const run = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    run("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    run("add", ".");
    run("commit", "-qm", "init");
    writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n");
    writeFileSync(path.join(repo, "new.txt"), "fresh\n");

    const host = remoteGitHost([]);
    const overview = await withGitHost(host, () => gitOverview(path.join(repo)));
    assert.ok(overview.repo);
    assert.deepEqual(
      overview.rows.map((r) => [r.path, r.section, r.additions]),
      [
        ["a.txt", "unstaged", 1],
        ["new.txt", "untracked", 0],
      ],
    );
    const diffs = await withGitHost(host, () =>
      gitDiffs({
        cwd: repo,
        files: [
          { path: "a.txt", section: "unstaged" },
          { path: "new.txt", section: "untracked" },
        ],
      }),
    );
    assert.match(diffs["unstaged:a.txt"].diff, /^\+two$/m);
    assert.match(diffs["untracked:new.txt"].diff, /^\+fresh$/m);
    assert.deepEqual(await withGitHost(host, () => gitOverview(root)), { repo: false });
  }),
);

test(
  "agent history is read from the remote host's transcripts",
  withFakeSsh(async (root) => {
    const project = path.join(root, "proj");
    mkdirSync(project);
    const dir = path.join(root, ".claude", "projects", "-proj");
    mkdirSync(dir, { recursive: true });
    const transcript = (id: string, cwd: string, text: string) =>
      writeFileSync(
        path.join(dir, `${id}.jsonl`),
        [
          JSON.stringify({ type: "user", cwd, gitBranch: "main", message: { content: text } }),
          JSON.stringify({ type: "assistant", message: { content: "ok" } }),
        ].join("\n") + "\n",
      );
    transcript("11111111-1111-1111-1111-111111111111", project, "hello remote");
    // Claude's current title sits after the head, near the end of the file.
    writeFileSync(
      path.join(dir, "11111111-1111-1111-1111-111111111111.jsonl"),
      Array.from({ length: 60 }, () => JSON.stringify({ type: "assistant", message: { content: "ok" } })).join("\n") +
        "\n" + JSON.stringify({ type: "ai-title", aiTitle: "Remote greeting" }) + "\n",
      { flag: "a" },
    );
    transcript("22222222-2222-2222-2222-222222222222", path.join(root, "gone"), "deleted worktree");
    writeFileSync(path.join(dir, "agent-sub.jsonl"), "{}\n");

    const exec = (script: string, args: string[]) => remoteSh([], script, args);
    const all = await listRemoteAgentSessions(exec, "host-a", "claude");
    assert.deepEqual(
      all.sessions?.map((s) => [s.sessionId, s.preview, s.gitBranch, !!s.cwdMissing]).sort(),
      [
        ["11111111-1111-1111-1111-111111111111", "hello remote", "main", false],
        ["22222222-2222-2222-2222-222222222222", "deleted worktree", "main", true],
      ],
    );
    assert.equal(all.nextCursor, null);

    const scoped = await listRemoteAgentSessions(exec, "host-a", "claude", [project], 0, 1);
    assert.deepEqual(scoped.sessions?.map((s) => s.preview), ["hello remote"]);

    // A running tmux session looks up just its own conversation, by ID.
    const byId = await remoteAgentSessionsById(exec, "host-a", "claude", [
      "11111111-1111-1111-1111-111111111111",
      "33333333-3333-3333-3333-333333333333",
    ]);
    assert.deepEqual(
      [...byId].map(([id, s]) => [id, s.title, s.preview]),
      [["11111111-1111-1111-1111-111111111111", "Remote greeting", "hello remote"]],
    );

    // No transcripts at all on the host is an empty list, not an error.
    assert.deepEqual(await listRemoteAgentSessions(exec, "host-a", "codex"), { sessions: [], nextCursor: null });

    // codex records the project's AGENTS.md as a user message before the prompt.
    const day = path.join(root, ".codex", "sessions", "2026", "10", "03");
    mkdirSync(day, { recursive: true });
    const userText = (text: string) =>
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    writeFileSync(
      path.join(day, "rollout-2026-10-03T00-00-00-abc.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "abc", cwd: project } }),
        userText(`# AGENTS.md instructions for ${project}\n\n<INSTRUCTIONS>be nice</INSTRUCTIONS>`),
        userText("<environment_context>…</environment_context>"),
        userText("fix the login bug"),
      ].join("\n") + "\n",
    );
    writeFileSync(
      path.join(root, ".codex", "session_index.jsonl"),
      JSON.stringify({ id: "abc", thread_name: "fix the login" }) + "\n" + JSON.stringify({ id: "abc", thread_name: "Login bug fix" }) + "\n",
    );
    // Deleting goes through the same listing, on the host.
    const goneId = "22222222-2222-2222-2222-222222222222";
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(path.join(dir, `${goneId}.jsonl`), old, old);
    mkdirSync(path.join(dir, goneId));
    await deleteRemoteAgentSession(exec, "host-a", "claude", goneId);
    assert.equal(existsSync(path.join(dir, `${goneId}.jsonl`)), false);
    assert.equal(existsSync(path.join(dir, goneId)), false);
    assert.deepEqual(
      (await listRemoteAgentSessions(exec, "host-a", "claude")).sessions?.map((s) => s.sessionId),
      ["11111111-1111-1111-1111-111111111111"],
    );

    const codex = await listRemoteAgentSessions(exec, "host-a", "codex");
    assert.deepEqual(codex.sessions?.map((s) => [s.sessionId, s.title, s.preview]), [["abc", "Login bug fix", "fix the login bug"]]);
  }),
);

test(
  "remote codex history with large transcript heads is fetched in bounded round trips",
  withFakeSsh(async (root) => {
    const project = path.join(root, "proj");
    mkdirSync(project);
    const day = path.join(root, ".codex", "sessions", "2026", "10", "03");
    mkdirSync(day, { recursive: true });
    // Recent codex writes ~150 KB of instructions up front; 80 such heads in a
    // scoped (100-file) batch exceed remoteSh's 16 MB output cap.
    const instructions = "x".repeat(240 * 1024);
    for (let i = 0; i < 80; i++) {
      const id = `s${String(i).padStart(2, "0")}`;
      writeFileSync(
        path.join(day, `rollout-2026-10-03T00-00-${id}.jsonl`),
        [
          JSON.stringify({ type: "session_meta", payload: { id, cwd: project, base_instructions: instructions } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `task ${id}` } }),
        ].join("\n") + "\n",
      );
    }
    const exec = (script: string, args: string[]) => remoteSh([], script, args);
    const page = await listRemoteAgentSessions(exec, "host-big", "codex", [project], 0, 100);
    assert.equal(page.sessions?.length, 80);
    assert.equal(page.nextCursor, null);
  }),
);

test(
  "remote heads cut long strings without breaking escapes or characters",
  withFakeSsh(async (root) => {
    const project = path.join(root, "proj");
    mkdirSync(project);
    const day = path.join(root, ".codex", "sessions", "2026", "10", "04");
    mkdirSync(day, { recursive: true });
    // Raw JSON string bodies whose 1024-byte cut lands inside each kind of escape.
    const escapes = ["\\u00e9", "\\\\", '\\"', "\\n", "\\\\\\u00e9"];
    const expected: string[][] = [];
    let n = 0;
    for (const esc of escapes) {
      for (let pad = 1016; pad <= 1024; pad++) {
        const id = `e${n++}`;
        const body = "a".repeat(pad) + esc + esc + "tail";
        const cjk = "汉".repeat(400);
        writeFileSync(
          path.join(day, `rollout-2026-10-04T00-00-${id}.jsonl`),
          [
            `{"type":"session_meta","payload":{"id":"${id}","cwd":${JSON.stringify(project)},"base_instructions":{"text":"${body}"},"git":{"branch":"b"}}}`,
            JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: "x".repeat(5000) } }),
            `{"type":"event_msg","payload":{"type":"user_message","message":"${body}"}}`,
            JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: cjk } }),
          ].join("\n") + "\n",
        );
        expected.push([id, "b"]);
      }
    }
    const exec = (script: string, args: string[]) => remoteSh([], script, args);
    const page = await listRemoteAgentSessions(exec, "host-esc", "codex", [], 0, 100);
    assert.deepEqual(page.sessions?.map((s) => [s.sessionId, s.gitBranch]).sort(), expected.sort());
    for (const s of page.sessions ?? []) assert.match(s.preview, /^a{160}$/);

    // A multi-byte character cut at the boundary is dropped, not shown as U+FFFD.
    writeFileSync(
      path.join(day, "rollout-2026-10-04T00-01-cjk.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "cjk", cwd: project } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: " ".repeat(700) + "汉".repeat(400) } }),
      ].join("\n") + "\n",
    );
    const cjk = (await listRemoteAgentSessions(exec, "host-esc", "codex", [], 0, 100)).sessions?.find((s) => s.sessionId === "cjk");
    assert.ok(cjk && cjk.preview.length > 0 && !cjk.preview.includes("�"), cjk?.preview);
  }),
);

test("moving an SSH file preserves its name and refuses conflicting destinations", withFakeSsh(async (root) => {
  const dir = path.join(root, "target ' folder");
  mkdirSync(dir);
  const name = "-report $(test).bin";
  const source = path.join(root, name);
  const target = path.join(dir, name);
  const bytes = Buffer.from([0, 255, 13, 10]);
  writeFileSync(source, bytes);
  await remoteMoveFile([], source, dir);
  assert.equal(existsSync(source), false);
  assert.deepEqual(readFileSync(target), bytes);

  writeFileSync(source, "keep this");
  await assert.rejects(remoteMoveFile([], source, dir), /already exists/);
  assert.deepEqual(readFileSync(target), bytes);
  rmSync(target);
  symlinkSync("missing", target);
  await assert.rejects(remoteMoveFile([], source, dir), /already exists/);
  await assert.rejects(remoteMoveFile([], source, path.join(root, "missing")), /not a directory/);
  await assert.rejects(remoteMoveFile([], dir, root), /not a file/);
  assert.equal(readFileSync(source, "utf8"), "keep this");
}));

test("folder uploads preserve binary bytes and quote destination names", withFakeSsh(async (root) => {
  const dir = path.join(root, "folder ' $name");
  mkdirSync(dir);
  const file = path.join(root, "file ' $(echo injected).bin");
  const bytes = Buffer.from([0, 255, 128, 13, 10, 42]);
  writeFileSync(file, bytes);
  await remoteUpload([], dir, [file]);
  assert.deepEqual(readFileSync(path.join(dir, path.basename(file))), bytes);
  await assert.rejects(remoteUpload([], dir, [file]));
  assert.deepEqual(readFileSync(path.join(dir, path.basename(file))), bytes);
}));

test("folder uploads reject missing destinations and local directories", withFakeSsh(async (root) => {
  const file = path.join(root, "test.txt");
  writeFileSync(file, "test");
  await assert.rejects(remoteUpload([], path.join(root, "missing"), [file]));
  await assert.rejects(remoteUpload([], root, [root]), /regular files/);
}));

/** Start a remote watch and collect what it reports. */
function startWatch(file: string) {
  const events: string[] = [];
  const waiters: Array<() => void> = [];
  const push = (e: string) => {
    events.push(e);
    waiters.splice(0).forEach((w) => w());
  };
  const abort = new AbortController();
  void remoteWatch(
    [],
    file,
    { onReady: () => push("ready"), onChange: () => push("change"), onEnd: () => push("end") },
    abort.signal,
  );
  const until = async (count: number, event: string) => {
    const deadline = Date.now() + 8_000;
    while (events.filter((e) => e === event).length < count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${event}; saw ${events.join(",")}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  };
  return { events, until, stop: () => abort.abort() };
}

for (const mode of ["polling", "inotifywait"] as const) {
  test(
    `remote watch reports writes, save-by-rename and deletion (${mode})`,
    withFakeSsh(async (root) => {
      if (mode === "inotifywait") {
        // Stands in for a host's inotifywait: "an event" every 200 ms.
        writeFileSync(path.join(root, "bin", "inotifywait"), "#!/bin/sh\nsleep 0.2\n", { mode: 0o755 });
      }
      const file = path.join(root, "it's watched.txt");
      writeFileSync(file, "one");
      const watch = startWatch(file);
      try {
        await watch.until(1, "ready");
        // A same-second rewrite is still caught: the signature has sub-second mtime and size.
        writeFileSync(file, "two!");
        await watch.until(1, "change");
        const tmp = path.join(root, "tmp");
        writeFileSync(tmp, "four");
        execFileSync("mv", [tmp, file]);
        await watch.until(2, "change");
        rmSync(file);
        await watch.until(3, "change");
        assert.ok(!watch.events.includes("end"));
      } finally {
        watch.stop();
      }
    }),
  );
}

test(
  "remote watch reports its end when the host side exits",
  withFakeSsh(async (root) => {
    // An ssh that can't reach the host.
    writeFileSync(path.join(root, "bin", "ssh"), "#!/bin/sh\necho 'ssh: connect to host failed' >&2\nexit 255\n", {
      mode: 0o755,
    });
    const watch = startWatch(path.join(root, "x"));
    await watch.until(1, "end");
    assert.deepEqual(watch.events, ["end"]);
  }),
);

for (const mode of ["polling", "inotifywait"] as const) {
  test(
    `remote dir watch reports which directory's listing changed (${mode})`,
    withFakeSsh(async (root) => {
      if (mode === "inotifywait") {
        writeFileSync(path.join(root, "bin", "inotifywait"), "#!/bin/sh\nsleep 0.2\n", { mode: 0o755 });
      }
      // Names that would garble a line-based protocol are reported by index.
      const a = path.join(root, "it's a\ndir");
      const b = path.join(root, "b");
      mkdirSync(a);
      mkdirSync(b);
      writeFileSync(path.join(a, "x"), "1");
      const seen: string[] = [];
      let ready = false;
      let ended = false;
      const abort = new AbortController();
      void remoteWatchDirs([], [a, b], {
        onReady: () => (ready = true),
        onChange: (dir) => seen.push(dir),
        onEnd: () => (ended = true),
      }, abort.signal);
      const until = async (check: () => boolean, what: string) => {
        const deadline = Date.now() + 8_000;
        while (!check()) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; saw ${JSON.stringify(seen)}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };
      try {
        await until(() => ready, "ready");
        writeFileSync(path.join(b, "new"), "hi");
        await until(() => seen.includes(b), "a new entry in b");
        assert.ok(!seen.includes(a));
        // A file's contents changing shows in its size/date, so it counts too.
        writeFileSync(path.join(a, "x"), "12345");
        await until(() => seen.includes(a), "a modified file in a");
        assert.ok(!ended);
      } finally {
        abort.abort();
      }
    }),
  );
}

test(
  "remote dir watch follows a symlinked directory to its contents",
  withFakeSsh(async (root) => {
    const real = path.join(root, "real");
    mkdirSync(real);
    const link = path.join(root, "link");
    symlinkSync(real, link);
    const seen: string[] = [];
    let ready = false;
    const abort = new AbortController();
    void remoteWatchDirs([], [link], {
      onReady: () => (ready = true),
      onChange: (dir) => seen.push(dir),
      onEnd: () => {},
    }, abort.signal);
    try {
      const deadline = Date.now() + 8_000;
      while (!ready) {
        if (Date.now() > deadline) throw new Error("timed out waiting for ready");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      writeFileSync(path.join(real, "inside"), "x");
      while (!seen.includes(link)) {
        if (Date.now() > deadline) throw new Error("timed out waiting for a change inside the link's target");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      abort.abort();
    }
  }),
);

test("progressive history bounds cold reads and reuses the host index for sparse projects", async () => {
  const id = "11111111-1111-1111-1111-111111111111";
  const paths = Array.from({ length: 2000 }, (_, i) =>
    `rollout-${String(i).padStart(4, "0")}-${i === 0 ? id : i}.jsonl`);
  let listings = 0, titles = 0, heads = 0;
  const exec = async (script: string, args: string[]) => {
    if (script.includes("find .")) {
      listings++;
      return Buffer.from("/sim/\n" + paths.map((file) => `250000/123/./${file}`).join("\n"));
    }
    if (script.includes("session_index.jsonl")) {
      titles++;
      return Buffer.from("");
    }
    if (script.includes('for d;')) return Buffer.from("1\n");
    heads += args.length - 4;
    return Buffer.from(args.slice(4).map((file) => {
      const n = Number(/rollout-(\d+)/.exec(file)![1]);
      const cwd = n < 5 || n === 1999 ? "/repo" : "/elsewhere";
      return "\x1e" + file + "\n" +
        JSON.stringify({ type: "session_meta", payload: { id: n ? String(n) : id, cwd } }) + "\n" +
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "hello" } }) + "\n";
    }).join(""));
  };
  const read = (cursor: number | string, root = "/repo") =>
    listRemoteAgentSessions(exec, "progressive", "codex", [root], cursor, 30, { progressive: true });
  let page = await read(0);
  assert.equal(page.sessions?.length, 5);
  assert.ok(page.nextCursor);
  assert.equal(heads, 30);
  const linked = await remoteAgentSessionsById(exec, "progressive", "codex", [id]);
  assert.equal(linked.get(id)?.cwd, "/repo");
  const ids = page.sessions!.map((s) => s.sessionId);
  while (page.nextCursor) {
    const before: number = heads;
    const cursor = page.nextCursor;
    page = await read(cursor);
    assert.notEqual(page.nextCursor, cursor);
    assert.ok(heads - before <= 120);
    ids.push(...page.sessions!.map((s) => s.sessionId));
  }
  assert.deepEqual(ids, [id, "1", "2", "3", "4", "1999"]);
  assert.deepEqual((await read(0)).sessions?.map((s) => s.sessionId), ids);
  const first = await read(0, "/elsewhere");
  assert.equal((await read(first.nextCursor!, "/elsewhere")).sessions?.[0].sessionId, "35");
  assert.deepEqual({ listings, titles, heads }, { listings: 1, titles: 1, heads: 2000 });
  const dense = await listRemoteAgentSessions(exec, "another-host", "codex", ["/"], 0, 30, { progressive: true });
  assert.equal(dense.sessions?.length, 30);
  assert.deepEqual({ listings, titles, heads }, { listings: 2, titles: 2, heads: 2030 });

  // A fresh listing after eviction can lose both the cursor file and older entries.
  paths.splice(28, 2);
  const resumed = await listRemoteAgentSessions(exec, "fresh-list", "codex", ["/"], dense.nextCursor!, 30, { progressive: true });
  assert.equal(resumed.sessions?.[0].sessionId, "30");
});

test("aborting a history request removes queued SSH commands", async () => {
  const conn = ["history-cancellation"];
  const held: ChannelSlot[] = [];
  try {
    for (let i = 0; i < 8; i++) held.push(await acquireChannel(conn));
    const controller = new AbortController();
    const queued = remoteSh(conn, "true", [], { signal: controller.signal, timeoutMs: 1000 });
    controller.abort();
    await assert.rejects(queued, { name: "AbortError" });
    held.pop()!.release();
    (await acquireChannel(conn)).release();
  } finally {
    held.forEach((slot) => slot.release());
  }
});

test("aborting a running history command stops its SSH client", withFakeSsh(async (root) => {
  // Stand in for a client blocked waiting for a remote response.
  writeFileSync(path.join(root, "bin", "ssh"), "#!/bin/sh\necho ready\nexec sleep 5\n");
  const controller = new AbortController();
  const command = remoteSh(["history-running"], "true", [], {
    signal: controller.signal,
    onStdout: () => controller.abort(),
    timeoutMs: 1500,
  });
  await assert.rejects(command, { name: "AbortError" });
}));

test("shared history scans stop only when the last reader cancels", async () => {
  let calls = 0;
  let finish!: (data: Buffer) => void;
  let scan!: AbortSignal;
  const exec = async (_script: string, _args: string[], options?: { signal?: AbortSignal }) => {
    calls++;
    scan = options!.signal!;
    return new Promise<Buffer>((resolve, reject) => {
      finish = resolve;
      scan.addEventListener("abort", () => reject(scan.reason));
    });
  };
  const read = (signal: AbortSignal, host = "shared") =>
    listRemoteAgentSessions(exec, host, "codex", [], 0, 30, { progressive: true, signal });
  const one = new AbortController();
  const two = new AbortController();
  const first = read(one.signal);
  const second = read(two.signal);
  one.abort();
  assert.equal(scan.aborted, false);
  await assert.rejects(first, { name: "AbortError" });
  finish(Buffer.from("/sim/\n"));
  assert.deepEqual((await second).sessions, []);
  assert.equal(calls, 1);

  const last = read(two.signal, "sole-reader");
  two.abort();
  await assert.rejects(last, { name: "AbortError" });
  assert.equal(scan.aborted, true);
});
