import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import type { GitHost } from "./git.js";
import {
  acquireChannel,
  REMOTE_DEADLINE_GRACE_MS,
  remoteShCommand,
  shellQuote,
  type ChannelSlot,
} from "./remoteCommand.js";

// File-tree access for SSH panes. Every operation is one short POSIX `sh`
// script run over the pane's existing OpenSSH master connection (see
// SshPortForwarding.execArgs), so browsing never re-authenticates and needs
// nothing installed remotely beyond coreutils/BSD userland or BusyBox.
//
// The script travels the same way as sshRemoteDirCommand's: the remote login
// shell (which may be fish or csh) only ever sees `exec sh -c '<script>'`
// followed by single-quoted arguments. Scripts are kept to one line and free
// of `!` so csh has nothing to expand.

const SSH_TIMEOUT_MS = 15_000;

/** Expand a leading `~` in $1 the way the user would expect from a shell. */
const EXPAND_P = 'p=$1; case $p in "~") p=$HOME;; "~/"*) p=$HOME/${p#"~/"};; esac;';

/**
 * Print the cwd of the pane's interactive shell. Every channel multiplexed
 * over one connection is a child of the same sshd session process, so the
 * interactive shell is our sibling — the only one holding a tty (ps prints
 * `?`/`??` otherwise). Linux exposes its cwd in /proc; BSD/macOS via lsof.
 */
const LIVE_CWD =
  "c=; for pid in $( { ps -A -o pid= -o ppid= -o tty= 2>/dev/null || ps -o pid= -o ppid= -o tty=; } | " +
  "awk -v pp=\"$PPID\" '$2 == pp && $3 ~ /[0-9]/ {print $1}'); do " +
  'c=$(readlink "/proc/$pid/cwd" 2>/dev/null) || ' +
  'c=$(lsof -a -d cwd -p "$pid" -Fn 2>/dev/null | sed -n "s/^n//p" | head -n 1); ' +
  '[ -n "$c" ] && break; done;';

/**
 * List one directory: its absolute path on the first line, then one
 * `type/size/mtime/name` line per entry. `/` cannot occur in a name, so the
 * name is simply the rest of the line. GNU/BusyBox and BSD stat disagree on
 * flags, so probe which one this is; with neither, fall back to types only.
 * Unmatched globs and broken symlinks just make stat complain to /dev/null.
 */
const LIST_ENTRIES =
  "pwd; " +
  "if stat -c %n / >/dev/null 2>&1; then stat -L -c '%F/%s/%Y/%n' -- .* * 2>/dev/null; " +
  "elif stat -f %N / >/dev/null 2>&1; then stat -L -f '%HT/%z/%m/%N' -- .* * 2>/dev/null; " +
  "else for f in .* *; do if [ -d \"$f\" ]; then printf 'directory/0/0/%s\\n' \"$f\"; " +
  "elif [ -e \"$f\" ]; then printf 'file/0/0/%s\\n' \"$f\"; fi; done; fi; exit 0";

/** $1 = directory (may start with ~). */
const LIST_SCRIPT = `${EXPAND_P} cd -- "$p" || exit 3; ${LIST_ENTRIES}`;

/** $1 = fallback directory (may be empty). cd to the live shell's cwd, else
 *  the fallback, else $HOME. */
const CD_SESSION =
  `${LIVE_CWD} ${EXPAND_P} ` +
  '{ [ -n "$c" ] && cd -- "$c" 2>/dev/null; } || { [ -n "$p" ] && cd -- "$p" 2>/dev/null; } || cd || exit 3;';

const LIST_SESSION_SCRIPT = `${CD_SESSION} ${LIST_ENTRIES}`;

/** $1 = file, $2 = byte cap. Prints the size on a line, then the content. */
const READ_SCRIPT =
  `${EXPAND_P} [ -f "$p" ] || { echo "not a file" >&2; exit 3; }; ` +
  'wc -c < "$p" || exit 3; head -c "$2" < "$p"';

/** $1 = file, $2 = start offset, $3 = byte count (empty = to the end). */
const MEDIA_SCRIPT =
  `${EXPAND_P} [ -f "$p" ] || { echo "not a file" >&2; exit 3; }; ` +
  'wc -c < "$p" || exit 3; ' +
  'if [ -n "$3" ]; then tail -c +"$(($2 + 1))" < "$p" | head -c "$3"; else tail -c +"$(($2 + 1))" < "$p"; fi';

/** $1 = file. Content arrives on stdin. */
const WRITE_SCRIPT = `${EXPAND_P} cat > "$p"`;

/** $1 = entry, $2 = new base name (validated by the caller). Refuses to
 *  overwrite: `mv` onto an existing directory would move INTO it instead. */
const RENAME_SCRIPT =
  `${EXPAND_P} { [ -e "$p" ] || [ -L "$p" ]; } || { echo "no such file or directory" >&2; exit 3; }; ` +
  't=$(dirname -- "$p")/$2; if [ -e "$t" ] || [ -L "$t" ]; then echo "$2 already exists" >&2; exit 3; fi; ' +
  'mv -- "$p" "$t"';

/** $1 = directory, $2 = new base name (validated by the caller), $3 = `dir`
 *  for a folder, else an empty file. Refuses to touch anything already there. */
const CREATE_SCRIPT =
  `${EXPAND_P} [ -d "$p" ] || { echo "not a directory" >&2; exit 3; }; ` +
  't=$p/$2; if [ -e "$t" ] || [ -L "$t" ]; then echo "$2 already exists" >&2; exit 3; fi; ' +
  'if [ "$3" = dir ]; then mkdir -- "$t"; else : > "$t"; fi';

/** $1 = entry. A symlink is removed itself, never what it points to. */
const DELETE_SCRIPT =
  `${EXPAND_P} { [ -e "$p" ] || [ -L "$p" ]; } || { echo "no such file or directory" >&2; exit 3; }; ` +
  'rm -rf -- "$p"';

/**
 * $1 = file. Watch it until the channel goes away: `ready` once, then a
 * `changed` line each time its stat signature (mtime, size, inode — so a
 * save-by-rename counts) moves. With inotifywait on the host it sleeps on the
 * file's directory and wakes the moment anything there changes; otherwise it
 * polls the signature once a second. A symlink's target's directory is
 * watched as well, re-resolved each round in case the link moves. Either way it prints `.` every ~15 s
 * when quiet: a client that went away only shows up as a failed write, and
 * without one an idle watcher would hold its sshd session forever.
 */
const WATCH_SCRIPT =
  `${EXPAND_P} ` +
  "if stat -c %n / >/dev/null 2>&1; then st() { stat -L -c '%y %s %i' -- \"$p\" 2>/dev/null; }; " +
  "else st() { stat -L -f '%Fm %z %i' -- \"$p\" 2>/dev/null || stat -L -f '%m %z %i' -- \"$p\" 2>/dev/null; }; fi; " +
  "if command -v inotifywait >/dev/null 2>&1; then " +
  'w() { r=$(readlink -f -- "$p" 2>/dev/null || realpath -- "$p" 2>/dev/null) || r=$p; [ -n "$r" ] || r=$p; ' +
  'inotifywait -qq -t 15 -e close_write,moved_to,create,delete,move_self,delete_self -- "$(dirname -- "$p")" "$(dirname -- "$r")" >/dev/null 2>&1; [ $? -eq 1 ] && sleep 1; }; ' +
  "else w() { sleep 1; }; fi; " +
  "m=$(st); h=$(date +%s); echo ready || exit 0; " +
  'while :; do w; n=$(st); if [ "$n" = "$m" ]; then t=$(date +%s); if [ $((t - h)) -ge 15 ]; then h=$t; echo . || exit 0; fi; ' +
  "else m=$n; h=$(date +%s); echo changed || exit 0; fi; done";

/**
 * $1… = directories. Watch them until the channel goes away: `ready` once,
 * then the 1-based index of a directory each time its listing changes —
 * compared as a checksum of `ls -la` with full timestamps, so entries coming
 * and going and files' sizes and dates all count. With inotifywait on the
 * host it sleeps on all of them at once and wakes the moment one changes
 * (then settles briefly, so one burst is one report); otherwise it re-checks
 * them every 2 s. Each directory is listed as `dir/`, so a symlink to a
 * directory lists what's in it rather than the link itself. Heartbeats like
 * WATCH_SCRIPT's.
 */
const WATCH_DIRS_SCRIPT =
  "if LC_ALL=C ls -la --full-time / >/dev/null 2>&1; then l() { LC_ALL=C ls -la --full-time -- \"$1/\" 2>/dev/null | cksum; }; " +
  "elif LC_ALL=C ls -laT / >/dev/null 2>&1; then l() { LC_ALL=C ls -laT -- \"$1/\" 2>/dev/null | cksum; }; " +
  "else l() { LC_ALL=C ls -la -- \"$1/\" 2>/dev/null | cksum; }; fi; " +
  "if command -v inotifywait >/dev/null 2>&1; then " +
  'w() { inotifywait -qq -t 15 -e close_write,create,delete,moved_to,moved_from,attrib,move_self,delete_self -- "$@" >/dev/null 2>&1; ' +
  "[ $? -eq 1 ] && sleep 2; sleep 0.3 2>/dev/null || sleep 1; }; " +
  "else w() { sleep 2; }; fi; " +
  'f=; h=$(date +%s); while :; do i=0; for d in "$@"; do i=$((i + 1)); n=$(l "$d"); eval "o=\\${s$i-}"; ' +
  'if [ "$n" = "$o" ]; then :; else eval "s$i=\\$n"; if [ -n "$f" ]; then h=$(date +%s); echo "$i" || exit 0; fi; fi; done; ' +
  "if [ -z \"$f\" ]; then f=1; echo ready || exit 0; fi; " +
  "t=$(date +%s); if [ $((t - h)) -ge 15 ]; then h=$t; echo . || exit 0; fi; " +
  'w "$@"; done';

export interface RemoteFsEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

export interface RemoteListing {
  path: string;
  parent: string | null;
  entries: RemoteFsEntry[];
}

/** Parse LIST_ENTRIES output. Exported for tests. */
export function parseRemoteListing(output: string): RemoteListing {
  const lines = output.split("\n");
  const dir = lines[0]?.trim();
  if (!dir?.startsWith("/")) throw new Error("unexpected directory listing from remote host");
  const entries: RemoteFsEntry[] = [];
  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    const match = /^([^/]*)\/(\d+)\/(\d+)\/(.+)$/.exec(line);
    if (!match) continue;
    const name = match[4];
    if (name === "." || name === ".." || seen.has(name)) continue;
    seen.add(name);
    entries.push({
      name,
      isDir: match[1].trim().toLowerCase() === "directory",
      size: Number(match[2]),
      mtimeMs: Number(match[3]) * 1000,
    });
  }
  entries.sort((a, b) =>
    a.isDir === b.isDir
      ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
      : a.isDir
        ? -1
        : 1,
  );
  const parent = path.posix.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, entries };
}

/** Split `<size>\n<bytes…>` as printed by READ_SCRIPT / MEDIA_SCRIPT. */
function splitSizeLine(buf: Buffer): { size: number; rest: Buffer } | null {
  const nl = buf.indexOf(0x0a);
  if (nl < 0) return null;
  const size = Number(buf.subarray(0, nl).toString("utf8").trim());
  if (!Number.isFinite(size)) throw new Error("unexpected file size from remote host");
  return { size, rest: buf.subarray(nl + 1) };
}

function stderrMessage(stderr: string, code: number | null): string {
  const text = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();
  return text?.replace(/^[\w/.-]*sh: (?:line )?(?:\d+: )?/, "") || `remote command failed (exit ${code})`;
}

export interface RemoteShOptions {
  signal?: AbortSignal;
  input?: string;
  maxBytes?: number;
  timeoutMs?: number;
  /** Consume stdout incrementally instead of retaining a second buffered copy. */
  onStdout?: (chunk: Buffer) => void;
}

/**
 * Run a fixed `sh` script on the host with `args` as $1…; resolves stdout.
 * Rejects with the script's last stderr line when it exits non-zero.
 */
export function remoteSh(
  sshArgs: string[],
  script: string,
  args: string[],
  options: RemoteShOptions = {},
): Promise<Buffer> {
  return run(sshArgs, script, args, { maxBytes: 16 * 1024 * 1024, ...options });
}

/** `code` lets callers tell a timeout apart from a command that failed. */
function timeoutError(): Error {
  return Object.assign(new Error("remote command timed out"), { code: "ETIMEDOUT" });
}

function run(
  sshArgs: string[],
  script: string,
  args: string[],
  options: RemoteShOptions & { maxBytes: number },
): Promise<Buffer> {
  // A caller's own budget counts from the call, including any wait for a
  // slot: the queued request leaves the queue when it runs out. The default
  // gives each command its full time once it runs.
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const timeout = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
  const signal = timeout && options.signal ? AbortSignal.any([timeout, options.signal]) : timeout ?? options.signal;
  // A burst of parallel calls (a git overview across worktrees) queues for
  // the connection's channels rather than having its opens refused.
  const queued = acquireChannel(sshArgs, { signal }).catch((error) => {
    options.signal?.throwIfAborted();
    throw timeout?.aborted ? timeoutError() : error;
  });
  return queued.then((slot) => {
    if (options.signal?.aborted) {
      slot.release();
      throw options.signal.reason;
    }
    // Both deadlines get what is left once the slot is ours: the host enforces
    // the same timeout, so a killed client frees its session (and channel).
    const timeoutMs = deadline === undefined ? SSH_TIMEOUT_MS : Math.max(0, deadline - Date.now());
    const command = remoteShCommand(script, args, timeoutMs);
    return runNow(sshArgs, command, { ...options, timeoutMs }, slot);
  });
}

function runNow(
  sshArgs: string[],
  command: string,
  options: RemoteShOptions & { maxBytes: number },
  slot: ChannelSlot,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [...sshArgs, command], { stdio: ["pipe", "pipe", "pipe"] });
    const abort = () => { child.kill(); };
    options.signal?.addEventListener("abort", abort, { once: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let outputError: Error | undefined;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? SSH_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (outputError) return;
      bytes += chunk.length;
      if (bytes > options.maxBytes) {
        outputError = new Error("remote output too large");
        child.kill();
        return;
      }
      try {
        if (options.onStdout) options.onStdout(chunk);
        else chunks.push(chunk);
      } catch (error) {
        outputError = error instanceof Error ? error : new Error(String(error));
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      slot.release();
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      // A killed client's session lingers until the host's own deadline fires.
      slot.release(timedOut || options.signal?.aborted ? REMOTE_DEADLINE_GRACE_MS : 0);
      if (options.signal?.aborted) reject(options.signal.reason);
      else if (outputError) reject(outputError);
      else if (timedOut) reject(timeoutError());
      else if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(stderrMessage(stderr, code)));
    });
    child.stdin.on("error", () => {
      /* the remote side exited first; the close handler reports why */
    });
    child.stdin.end(options.input ?? "");
  });
}

export async function remoteList(sshArgs: string[], dir: string): Promise<RemoteListing> {
  const out = await run(sshArgs, LIST_SCRIPT, [dir], { maxBytes: 16 * 1024 * 1024 });
  return parseRemoteListing(out.toString("utf8"));
}

/** List the interactive shell's live cwd, else `fallback`, else $HOME. */
export async function remoteListSession(sshArgs: string[], fallback: string): Promise<RemoteListing> {
  const out = await run(sshArgs, LIST_SESSION_SCRIPT, [fallback], {
    maxBytes: 16 * 1024 * 1024,
  });
  return parseRemoteListing(out.toString("utf8"));
}

/** The interactive shell's live cwd, else `fallback`, else $HOME. */
export async function remoteSessionCwd(sshArgs: string[], fallback: string, options: Pick<RemoteShOptions, "timeoutMs" | "signal"> = {}): Promise<string> {
  const out = (await remoteSh(sshArgs, `${CD_SESSION} pwd`, [fallback], options)).toString("utf8").trim();
  if (!out.startsWith("/")) throw new Error("unexpected directory from remote host");
  return out;
}

export async function remoteRead(
  sshArgs: string[],
  file: string,
  cap: number,
): Promise<{ size: number; content: Buffer }> {
  const out = await run(sshArgs, READ_SCRIPT, [file, String(cap)], {
    maxBytes: cap + 64,
  });
  const parsed = splitSizeLine(out);
  if (!parsed) throw new Error("unexpected file contents from remote host");
  return { size: parsed.size, content: parsed.rest };
}

export async function remoteWrite(sshArgs: string[], file: string, content: string): Promise<void> {
  await run(sshArgs, WRITE_SCRIPT, [file], { input: content, maxBytes: 64 * 1024 });
}

export async function remoteRename(sshArgs: string[], file: string, newName: string): Promise<void> {
  await run(sshArgs, RENAME_SCRIPT, [file, newName], { maxBytes: 64 * 1024 });
}

/** Move a file into an existing folder, preserving its name. mv -n can
 * succeed without moving anything, so verify the source disappeared. */
export async function remoteMoveFile(sshArgs: string[], file: string, dir: string): Promise<void> {
  const script =
    '[ -f "$1" ] || { echo "source is not a file" >&2; exit 3; }; ' +
    '[ -d "$2" ] || { echo "destination is not a directory" >&2; exit 3; }; ' +
    't=$2/${1##*/}; if [ -e "$t" ] || [ -L "$t" ]; then echo "destination already exists" >&2; exit 3; fi; ' +
    'mv -n -- "$1" "$2/" || exit 3; ' +
    'if [ -e "$1" ] || [ -L "$1" ]; then echo "file was not moved" >&2; exit 3; fi';
  await run(sshArgs, script, [file, dir], { maxBytes: 64 * 1024 });
}

export async function remoteCreate(
  sshArgs: string[],
  dir: string,
  name: string,
  kind: "file" | "folder",
): Promise<void> {
  await run(sshArgs, CREATE_SCRIPT, [dir, name, kind === "folder" ? "dir" : "file"], {
    maxBytes: 64 * 1024,
  });
}

export async function remoteDelete(sshArgs: string[], file: string): Promise<void> {
  await run(sshArgs, DELETE_SCRIPT, [file], { maxBytes: 64 * 1024 });
}

/**
 * Stream `[start, start + length)` of a remote file (to the end when length
 * is omitted). Resolves once the size line has arrived, with the rest of the
 * file still flowing through `body`. Aborting `signal` — the HTTP client went
 * away, even before the size line or while queued for a channel — kills the
 * stream; so does `kill()` for a caller that stops reading early.
 */
export async function remoteStream(
  sshArgs: string[],
  file: string,
  start: number,
  length?: number,
  signal?: AbortSignal,
): Promise<{ size: number; body: Readable; kill: () => void }> {
  const slot = await acquireChannel(sshArgs, { stream: true, signal });
  return new Promise((resolve, reject) => {
    const args = [file, String(start), length === undefined ? "" : String(length)];
    // No deadline: a long video legitimately streams for minutes, and a stream
    // the client abandons dies of SIGPIPE on its next write.
    const child: ChildProcess = spawn("ssh", [...sshArgs, remoteShCommand(MEDIA_SCRIPT, args, null)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = child.stdout!;
    let head = Buffer.alloc(0);
    let stderr = "";
    let settled = false;
    const kill = () => {
      if (child.exitCode === null) child.kill();
    };
    const onAbort = () => {
      kill();
      if (settled) return;
      settled = true;
      reject(new Error("request aborted"));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      signal?.removeEventListener("abort", onAbort);
      slot.release();
    };
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      let parsed: ReturnType<typeof splitSizeLine>;
      try {
        parsed = splitSizeLine(head);
      } catch (error) {
        settled = true;
        kill();
        reject(error);
        return;
      }
      if (!parsed) return;
      settled = true;
      stdout.off("data", onData);
      stdout.pause();
      if (parsed.rest.length) stdout.unshift(parsed.rest);
      resolve({ size: parsed.size, body: stdout, kill });
    };
    stdout.on("data", onData);
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      done();
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("close", (code) => {
      done();
      if (settled) return;
      settled = true;
      reject(new Error(stderrMessage(stderr, code)));
    });
  });
}

const GIT_SCRIPT = 'cd -- "$1" || exit 3; shift; exec git -c core.quotepath=false "$@"';

// Stable host identity lets git.ts cache immutable blobs across requests.
const gitHosts = new Map<string, GitHost>();

/** git.ts's view of a repo on the SSH host (see withGitHost). */
export function remoteGitHost(sshArgs: string[], signal?: AbortSignal): GitHost {
  const key = JSON.stringify(sshArgs);
  const cached = !signal && gitHosts.get(key);
  if (cached) return cached;
  const value: GitHost = {
    git: async (args, cwd) => (await remoteSh(sshArgs, GIT_SCRIPT, [cwd, ...args], { signal })).toString("utf8"),
    readHead: (abs, max) =>
      remoteRead(sshArgs, abs, max).then(
        ({ size, content }) => ({ buf: content, size }),
        () => null,
      ),
    path: path.posix,
  };
  if (signal) return value; // Never retain a request-specific cancellation signal.
  gitHosts.set(key, value);
  if (gitHosts.size > 32) gitHosts.delete(gitHosts.keys().next().value!);
  return value;
}

/** Stream local files into an explicit remote directory without touching the PTY. */
export async function remoteUpload(sshArgs: string[], dir: string, files: string[]): Promise<void> {
  for (const file of files) {
    if (!(await stat(file)).isFile()) throw new Error("Only regular files can be uploaded");
    const slot = await acquireChannel(sshArgs, { stream: true });
    try {
      const script = `${EXPAND_P} cd -- "$p" || exit 3; set -C; cat > "./$2"`;
      const child = spawn("ssh", [...sshArgs, remoteShCommand(script, [dir, path.basename(file)], null)], {
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 8192) stderr += chunk.toString("utf8");
      });
      const exited = new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderrMessage(stderr, code))));
      });
      const copied = pipeline(createReadStream(file), child.stdin).catch((error) => {
        child.kill();
        throw error;
      });
      const results = await Promise.allSettled([exited, copied]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } finally {
      slot.release();
    }
  }
}

interface WatchHandlers {
  onReady: () => void;
  onEnd: (error?: Error) => void;
}

/**
 * Run a watch script over its own long-lived channel (counted as a stream,
 * so watchers can't starve the file tree), passing each line it prints after
 * `ready` to `onLine`. `onEnd` fires when the watch stops for any reason other
 * than `signal` aborting — the connection dropped, say — so the caller can
 * tell its client to reconnect.
 */
async function runWatch(
  sshArgs: string[],
  script: string,
  args: string[],
  handlers: WatchHandlers & { onLine: (line: string) => void },
  signal: AbortSignal,
): Promise<void> {
  const slot = await acquireChannel(sshArgs, { stream: true, signal });
  if (signal.aborted) {
    slot.release();
    return;
  }
  const child = spawn("ssh", [...sshArgs, remoteShCommand(script, args, null)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let pending = "";
  const kill = () => {
    if (child.exitCode === null) child.kill();
  };
  signal.addEventListener("abort", kill, { once: true });
  child.stdout!.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "ready") handlers.onReady();
      else if (line !== ".") handlers.onLine(line);
    }
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    if (stderr.length < 8192) stderr += chunk.toString("utf8");
  });
  let ended = false;
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    signal.removeEventListener("abort", kill);
    slot.release();
    if (!signal.aborted) handlers.onEnd(error);
  };
  child.on("error", (error) => end(error));
  child.on("close", (code) => end(code ? new Error(stderrMessage(stderr, code)) : undefined));
}

/** Watch a remote file: `onChange` on every change after `onReady`. */
export function remoteWatch(
  sshArgs: string[],
  file: string,
  handlers: WatchHandlers & { onChange: () => void },
  signal: AbortSignal,
): Promise<void> {
  return runWatch(sshArgs, WATCH_SCRIPT, [file], {
    ...handlers,
    onLine: (line) => line === "changed" && handlers.onChange(),
  }, signal);
}

/**
 * Watch remote directories, all over one channel: `onChange(dir)` whenever
 * the listing of one of them (entries, sizes or dates) changes after
 * `onReady`.
 */
export function remoteWatchDirs(
  sshArgs: string[],
  dirs: string[],
  handlers: WatchHandlers & { onChange: (dir: string) => void },
  signal: AbortSignal,
): Promise<void> {
  return runWatch(sshArgs, WATCH_DIRS_SCRIPT, dirs, {
    ...handlers,
    // The host reports a 1-based index, so no name can garble the protocol.
    onLine: (line) => {
      const dir = dirs[Number(line) - 1];
      if (/^\d+$/.test(line) && dir !== undefined) handlers.onChange(dir);
    },
  }, signal);
}
