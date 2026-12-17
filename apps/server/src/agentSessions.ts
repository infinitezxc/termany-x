/**
 * Session-history readers for agent CLIs (the SideRail history browser).
 *
 * Each supported agent stores transcripts on disk in its own format:
 *  - claude: ~/.claude/projects/<path-slug>/<uuid>.jsonl — no cumulative token
 *    field anywhere, so usage totals require streaming the whole file.
 *  - codex:  ~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl — line 1 is
 *    session_meta; token_count events (with per-turn last_token_usage) are
 *    scattered through the file, so it's streamed end-to-end like claude.
 *
 * History is paginated and reads only transcript headers. Usage reads complete
 * files only when their mtime intersects the requested (maximum 31-day) range.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { RemoteShOptions } from "./remoteFs.js";
import { UUID_PATTERN } from "./uuid.js";

export interface AgentSession {
  sessionId: string;
  cwd: string | null;
  /** The conversation's first prompt. */
  preview: string;
  /** The agent's own name for the conversation, when it has one that is not
   *  just the first prompt cut short. */
  title?: string;
  mtimeMs: number;
  /** Cumulative tokens consumed over the session's lifetime (null if unknown). */
  totalTokens: number | null;
  /** Size of the live context as of the last turn (null if unknown). */
  contextTokens: number | null;
  /** Git branch the session ran on, as recorded in its transcript. */
  gitBranch: string | null;
  /** Set (per request, never cached) when `cwd` no longer exists on disk —
   * typically a worktree that has since been deleted. */
  cwdMissing?: true;
}

export interface AgentSessionPage {
  sessions: AgentSession[] | null;
  /** Opaque position of the next file to inspect; null means the scan is done. */
  nextCursor: string | null;
}

/** One day's token usage for one model within a single session file. */
export interface UsageBucket {
  date: string; // local YYYY-MM-DD
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of cacheWrite written with the 1-hour TTL (billed 2x input, not 1.25x). */
  cacheWrite1h: number;
}

/** UsageBucket aggregated across files, tagged with the owning agent + project. */
export interface AgentUsageRow extends UsageBucket {
  agent: string;
  /** The session's working directory (the "project"), null when unknown. */
  project: string | null;
}

interface ParsedFile {
  session: AgentSession;
  usage: UsageEntry[];
}

type UsageEntry = UsageBucket & { requestKey?: string };

const HEAD_LINES = 40;
export const DEFAULT_SESSION_PAGE_SIZE = 30;
const MAX_SESSION_PAGE_SIZE = 100;
const PREVIEW_CHARS = 160;

// Full token parses and lightweight session-head parses are cached separately.
// Opening history should never promote a cheap head read into a multi-GB usage
// scan, while a completed usage parse can still satisfy the history browser.
const fullCache = new Map<string, { mtimeMs: number; size: number; parsed: ParsedFile }>();
const sessionCache = new Map<string, { mtimeMs: number; size: number; session: AgentSession | null }>();
const fullInflight = new Map<string, Promise<ParsedFile | null>>();
const sessionInflight = new Map<string, Promise<AgentSession | null>>();

/** Bucket timestamps by the server's local calendar day (matches how users think about "today"). */
function localDate(ts: string): string | null {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addUsage(
  buckets: Map<string, UsageEntry>,
  date: string,
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  cacheWrite1h = 0,
  requestKey?: string,
): void {
  if (input + output + cacheRead + cacheWrite === 0) return; // e.g. <synthetic> rows
  const key = requestKey ?? `${date}|${model}`;
  let b = buckets.get(key);
  if (!b) {
    b = { date, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, requestKey };
    buckets.set(key, b);
  }
  b.input += input;
  b.output += output;
  b.cacheRead += cacheRead;
  b.cacheWrite += cacheWrite;
  b.cacheWrite1h += cacheWrite1h;
}

function cleanPreview(s: string): string {
  // Remote heads cut long strings mid-character; that tail decodes as U+FFFD.
  return s.replace(/\uFFFD+$/, "").replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
}

/**
 * A title only when it adds something: Codex first names a thread after its
 * prompt cut short, and that would just repeat the line under it.
 */
function sessionTitle(title: string | null | undefined, preview: string): string | undefined {
  const clean = cleanPreview(title ?? "");
  if (!clean) return undefined;
  const stem = clean.replace(/(?:\.\.\.|…)$/, "");
  return preview.startsWith(stem) ? undefined : clean;
}

const AI_TITLE = '"type":"ai-title"';
/** Bytes read from the end of a Claude transcript to find its current title,
 *  which Claude Code appends again every few turns. */
const TITLE_TAIL_BYTES = 256 * 1024;

/** The last AI title among `lines`, the one Claude Code currently shows. */
function lastAiTitle(lines: Iterable<string>): string | null {
  let title: string | null = null;
  for (const line of lines) {
    if (!line.includes(AI_TITLE)) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === "ai-title" && typeof entry.aiTitle === "string") title = entry.aiTitle;
    } catch {
      /* a line cut by the tail read or still being written */
    }
  }
  return title;
}

/** The last `bytes` of a local file as lines; the first, probably partial, is dropped. */
async function tailLines(abs: string, bytes: number): Promise<string[]> {
  const handle = await fs.promises.open(abs, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    await handle.close();
  }
}

/** Override a parsed session's title with Claude's AI title, when there is one. */
function withClaudeTitle(session: AgentSession, aiTitle: string | null): AgentSession {
  const title = sessionTitle(aiTitle ?? session.title, session.preview);
  const { title: _old, ...rest } = session;
  return title ? { ...rest, title } : rest;
}

/** Lines of a local transcript; breaking out of the loop closes the file. */
function fileLines(abs: string): AsyncIterable<string> {
  return readline.createInterface({
    input: fs.createReadStream(abs, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
}

/** Read only enough of a Claude transcript to render one history row. */
async function parseClaudeSessionHead(abs: string, st: { mtimeMs: number }): Promise<AgentSession> {
  const session = await parseClaudeHeadLines(fileLines(abs), abs, st.mtimeMs);
  return withClaudeTitle(session, lastAiTitle(await tailLines(abs, TITLE_TAIL_BYTES)));
}

/** `abs` only names the session (claude files are `<session id>.jsonl`). */
async function parseClaudeHeadLines(
  lines: AsyncIterable<string> | Iterable<string>,
  abs: string,
  mtimeMs: number,
): Promise<AgentSession> {
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let summary = "";
  let firstUserText = "";
  let lineNo = 0;
  for await (const line of lines) {
    lineNo++;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      if (lineNo >= HEAD_LINES) break;
      continue;
    }
    if (!cwd && typeof entry?.cwd === "string") cwd = entry.cwd;
    if (!gitBranch && typeof entry?.gitBranch === "string" && entry.gitBranch) gitBranch = entry.gitBranch;
    const ws = entry?.worktreeSession;
    if (typeof ws?.worktreeBranch === "string" && (!cwd || cwd === ws.worktreePath)) {
      gitBranch = ws.worktreeBranch;
      if (!cwd && typeof ws.worktreePath === "string") cwd = ws.worktreePath;
    }
    if (!summary && entry?.type === "summary" && typeof entry.summary === "string") summary = entry.summary;
    if (!firstUserText && entry?.type === "user" && !entry.isMeta) {
      const content = entry.message?.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.find((c: any) => c?.type === "text" && typeof c.text === "string")?.text ?? ""
            : "";
      const clean = text.trim();
      if (clean && !isInjectedContext(clean)) firstUserText = clean;
    }
    // A summary does not end the read: the first prompt is the line under it.
    if ((cwd && firstUserText) || lineNo >= HEAD_LINES) break;
  }
  const preview = cleanPreview(firstUserText || summary);
  const title = sessionTitle(summary, preview);
  return {
    sessionId: path.posix.basename(abs.replace(/\\/g, "/"), ".jsonl"),
    cwd,
    preview,
    ...(title ? { title } : {}),
    mtimeMs,
    // Totals require a full transcript pass; history pagination deliberately
    // stays lightweight. A cached usage parse fills these fields automatically.
    totalTokens: null,
    contextTokens: null,
    gitBranch,
  };
}

/** Read session_meta + the first real user prompt, then close the Codex file. */
async function parseCodexSessionHead(abs: string, st: { mtimeMs: number }): Promise<AgentSession | null> {
  return parseCodexHeadLines(fileLines(abs), st.mtimeMs);
}

/**
 * Context the CLIs record as user messages before the real prompt: tagged
 * blocks (environment_context, …) and, in codex, the project's AGENTS.md,
 * which comes as plain markdown headed `# AGENTS.md instructions for <dir>`.
 */
function isInjectedContext(text: string): boolean {
  return text.startsWith("<") || /^#\s*AGENTS\.md instructions\b/i.test(text);
}

async function parseCodexHeadLines(
  lines: AsyncIterable<string> | Iterable<string>,
  mtimeMs: number,
): Promise<AgentSession | null> {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let firstUserText = "";
  let lineNo = 0;
  for await (const line of lines) {
    lineNo++;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      if (lineNo >= HEAD_LINES) break;
      continue;
    }
    const p = entry?.payload;
    if (entry?.type === "session_meta" && p) {
      if (typeof p.id === "string") sessionId = p.id;
      if (typeof p.cwd === "string") cwd = p.cwd;
      if (typeof p.git?.branch === "string") gitBranch = p.git.branch;
    }
    if (!firstUserText) {
      let text = "";
      if (entry?.type === "response_item" && p?.type === "message" && p.role === "user") {
        text = Array.isArray(p.content)
          ? p.content.find((c: any) => c?.type === "input_text" && typeof c.text === "string")?.text ?? ""
          : "";
      } else if (entry?.type === "event_msg" && p?.type === "user_message" && typeof p.message === "string") {
        text = p.message;
      }
      const clean = text.trim();
      if (clean && !isInjectedContext(clean)) firstUserText = clean;
    }
    if ((sessionId && firstUserText) || lineNo >= HEAD_LINES) break;
  }
  if (!sessionId) return null;
  return {
    sessionId,
    cwd,
    preview: cleanPreview(firstUserText),
    mtimeMs,
    totalTokens: null,
    contextTokens: null,
    gitBranch,
  };
}

// ---------------------------------------------------------------------------
// claude

async function parseClaudeFile(abs: string, st: fs.Stats): Promise<ParsedFile> {
  return parseClaudeLines(fileLines(abs), abs, st.mtimeMs);
}

/** Full claude pass over `lines`; `abs` only names the session (as in parseClaudeHeadLines). */
async function parseClaudeLines(
  lines: AsyncIterable<string> | Iterable<string>,
  abs: string,
  mtimeMs: number,
): Promise<ParsedFile> {
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let summary = "";
  let firstUserText = "";
  let totalTokens = 0;
  let sawUsage = false;
  let contextTokens: number | null = null;
  let lineNo = 0;
  let aiTitle: string | null = null;
  const buckets = new Map<string, UsageEntry>();
  // A single assistant message is written as several JSONL lines (one per
  // content block), each repeating the same usage — dedupe by message id +
  // request id or every turn gets counted multiple times.
  const seen = new Set<string>();

  for await (const line of lines) {
    lineNo++;
    // Token usage rides on assistant lines throughout the file; regex instead
    // of JSON.parse keeps the full-file pass cheap (some lines are megabytes).
    if (line.includes('"usage"')) {
      const input = Number(/"input_tokens":(\d+)/.exec(line)?.[1] ?? 0);
      const cacheW = Number(/"cache_creation_input_tokens":(\d+)/.exec(line)?.[1] ?? 0);
      const cacheR = Number(/"cache_read_input_tokens":(\d+)/.exec(line)?.[1] ?? 0);
      const output = Number(/"output_tokens":(\d+)/.exec(line)?.[1] ?? 0);
      // Sidechains (subagents) consume tokens but run on their own context.
      if (!line.includes('"isSidechain":true')) {
        contextTokens = input + cacheW + cacheR + output;
      }
      const msgId = /"id":"(msg_[^"]+)"/.exec(line)?.[1];
      const reqId = /"requestId":"(req_[^"]+)"/.exec(line)?.[1];
      const dedupeKey = msgId ? `${msgId}:${reqId ?? ""}` : null;
      if (!dedupeKey || !seen.has(dedupeKey)) {
        if (dedupeKey) seen.add(dedupeKey);
        totalTokens += input + cacheW + cacheR + output;
        sawUsage = true;
        const ts = /"timestamp":"([^"]+)"/.exec(line)?.[1];
        const date = ts ? localDate(ts) : null;
        if (date) {
          const model = /"model":"([^"]+)"/.exec(line)?.[1] ?? "unknown";
          // Claude Code writes its cache with the 1-hour TTL; usage.cache_creation splits it out.
          const cacheW1h = Number(/"ephemeral_1h_input_tokens":(\d+)/.exec(line)?.[1] ?? 0);
          addUsage(buckets, date, model, input, output, cacheR, cacheW, Math.min(cacheW, cacheW1h), dedupeKey ?? undefined);
        }
      }
    }
    if (line.includes(AI_TITLE)) aiTitle = lastAiTitle([line]) ?? aiTitle;
    if (lineNo > HEAD_LINES || (cwd && firstUserText)) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // a line still being written
    }
    if (!cwd && typeof entry?.cwd === "string") cwd = entry.cwd;
    if (!gitBranch && typeof entry?.gitBranch === "string" && entry.gitBranch) gitBranch = entry.gitBranch;
    // A worktree session's early lines still carry the pre-enter branch; the
    // worktree-state record knows the branch the session actually ran on.
    const ws = entry?.worktreeSession;
    if (typeof ws?.worktreeBranch === "string" && (!cwd || cwd === ws.worktreePath)) {
      gitBranch = ws.worktreeBranch;
      if (!cwd && typeof ws.worktreePath === "string") cwd = ws.worktreePath;
    }
    if (!summary && entry?.type === "summary" && typeof entry.summary === "string") {
      summary = entry.summary;
    }
    if (!firstUserText && entry?.type === "user" && !entry.isMeta) {
      const content = entry.message?.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.find((c: any) => c?.type === "text" && typeof c.text === "string")?.text ?? ""
            : "";
      // Skip harness-generated wrappers (slash-command/system tags).
      const clean = text.trim();
      if (clean && !isInjectedContext(clean)) firstUserText = clean;
    }
  }

  const preview = cleanPreview(firstUserText || summary);
  const title = sessionTitle(aiTitle ?? summary, preview);
  return {
    session: {
      sessionId: path.posix.basename(abs.replace(/\\/g, "/"), ".jsonl"),
      cwd,
      preview,
      ...(title ? { title } : {}),
      mtimeMs,
      totalTokens: sawUsage ? totalTokens : null,
      contextTokens,
      gitBranch,
    },
    usage: [...buckets.values()],
  };
}

const CLAUDE_SESSION_ID = /^[0-9a-f][0-9a-f-]{34}[0-9a-f]$/;
const CLAUDE_SUBAGENT_FILE = /^agent-.+\.jsonl$/;

function isClaudeSessionFile(file: string): boolean {
  return file.endsWith(".jsonl") && CLAUDE_SESSION_ID.test(path.posix.basename(file, ".jsonl"));
}

function isClaudeSubagentFile(file: string): boolean {
  const dir = path.posix.dirname(file);
  return CLAUDE_SUBAGENT_FILE.test(path.posix.basename(file))
    && path.posix.basename(dir) === "subagents"
    && CLAUDE_SESSION_ID.test(path.posix.basename(path.posix.dirname(dir)));
}

async function listClaudeFiles(includeSubagents = false): Promise<string[]> {
  const root = path.join(os.homedir(), ".claude", "projects");
  const out: string[] = [];
  let projectDirs: fs.Dirent[] = [];
  try {
    projectDirs = (await fs.promises.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory());
  } catch {
    return out; // no ~/.claude — empty history, not an error
  }
  for (const proj of projectDirs) {
    const dir = path.join(root, proj.name);
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (isClaudeSessionFile(entry.name)) out.push(path.join(dir, entry.name));
      if (!includeSubagents || !entry.isDirectory() || !CLAUDE_SESSION_ID.test(entry.name)) continue;
      const subagents = path.join(dir, entry.name, "subagents");
      const files = await fs.promises.readdir(subagents).catch(() => []);
      for (const file of files) {
        if (CLAUDE_SUBAGENT_FILE.test(file)) out.push(path.join(subagents, file));
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// codex

async function parseCodexFile(abs: string, st: fs.Stats): Promise<ParsedFile | null> {
  return parseCodexLines(fileLines(abs), st.mtimeMs);
}

async function parseCodexLines(
  lines: AsyncIterable<string> | Iterable<string>,
  mtimeMs: number,
): Promise<ParsedFile | null> {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let firstUserText = "";
  let lineNo = 0;
  let model = "unknown";
  let totalTokens: number | null = null;
  let contextTokens: number | null = null;
  const buckets = new Map<string, UsageBucket>();

  for await (const line of lines) {
    lineNo++;
    // Cheap regex passes over every line (same rationale as claude): model
    // rides on turn_context, per-turn usage on token_count events.
    if (line.includes('"turn_context"')) {
      const m = /"model":"([^"]+)"/.exec(line)?.[1];
      if (m) model = m;
    }
    if (line.includes('"total_token_usage"')) {
      const total = /"total_token_usage":\{[^}]*"total_tokens":(\d+)/.exec(line);
      if (total) totalTokens = Number(total[1]); // cumulative — last one wins
      const last = /"last_token_usage":\{([^}]*)\}/.exec(line)?.[1];
      if (last) {
        const input = Number(/"input_tokens":(\d+)/.exec(last)?.[1] ?? 0);
        const cached = Number(/"cached_input_tokens":(\d+)/.exec(last)?.[1] ?? 0);
        const output = Number(/"output_tokens":(\d+)/.exec(last)?.[1] ?? 0);
        contextTokens = input + output;
        const ts = /"timestamp":"([^"]+)"/.exec(line)?.[1];
        const date = ts ? localDate(ts) : null;
        // codex counts cached tokens inside input_tokens — split them out so
        // the fields mean the same thing as claude's (input excludes cache).
        if (date) addUsage(buckets, date, model, Math.max(0, input - cached), output, cached, 0);
      }
    }
    if (lineNo > HEAD_LINES || (sessionId && firstUserText)) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const p = entry?.payload;
    if (entry?.type === "session_meta" && p) {
      if (typeof p.id === "string") sessionId = p.id;
      if (typeof p.cwd === "string") cwd = p.cwd;
      if (typeof p.git?.branch === "string") gitBranch = p.git.branch;
    }
    if (!firstUserText) {
      // User text appears both as response_item message rows and user_message
      // events; environment_context payloads are wrapped in tags — skip those.
      let text = "";
      if (entry?.type === "response_item" && p?.type === "message" && p.role === "user") {
        text = Array.isArray(p.content)
          ? p.content.find((c: any) => c?.type === "input_text" && typeof c.text === "string")?.text ?? ""
          : "";
      } else if (entry?.type === "event_msg" && p?.type === "user_message" && typeof p.message === "string") {
        text = p.message;
      }
      const clean = text.trim();
      if (clean && !isInjectedContext(clean)) firstUserText = clean;
    }
  }
  if (!sessionId) return null; // not a rollout file

  return {
    session: {
      sessionId,
      cwd,
      preview: cleanPreview(firstUserText),
      mtimeMs,
      totalTokens,
      contextTokens,
      gitBranch,
    },
    usage: [...buckets.values()],
  };
}

async function listCodexFiles(): Promise<string[]> {
  const root = path.join(os.homedir(), ".codex", "sessions");
  try {
    const names = await fs.promises.readdir(root, { recursive: true });
    return names
      .filter((f) => typeof f === "string" && /rollout-.*\.jsonl$/.test(f))
      .map((f) => path.join(root, f as string));
  } catch {
    return [];
  }
}

/**
 * Codex names threads in a separate append-only index: `{id, thread_name}`
 * lines, where the last line for an ID is its current name.
 */
function parseCodexTitles(text: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (!line.includes('"thread_name"')) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.id === "string" && typeof entry.thread_name === "string") titles.set(entry.id, entry.thread_name);
    } catch {
      /* cut by a tail read, or still being written */
    }
  }
  return titles;
}

/** Bytes read from the end of Codex's thread index — thousands of threads. */
const CODEX_INDEX_BYTES = 4 * 1024 * 1024;
let codexTitleCache: { abs: string; mtimeMs: number; size: number; titles: Map<string, string> } | null = null;

async function localCodexTitles(): Promise<Map<string, string>> {
  const abs = path.join(os.homedir(), ".codex", "session_index.jsonl");
  try {
    const st = await fs.promises.stat(abs);
    if (codexTitleCache?.abs !== abs || codexTitleCache.mtimeMs !== st.mtimeMs || codexTitleCache.size !== st.size) {
      codexTitleCache = { abs, mtimeMs: st.mtimeMs, size: st.size, titles: parseCodexTitles((await tailLines(abs, CODEX_INDEX_BYTES)).join("\n")) };
    }
    return codexTitleCache.titles;
  } catch {
    return new Map();
  }
}

/** Sessions with their Codex thread names; copies, as parsed sessions are cached. */
function withCodexTitles(sessions: AgentSession[], titles: Map<string, string>): AgentSession[] {
  return sessions.map((session) => {
    const title = sessionTitle(titles.get(session.sessionId), session.preview);
    return title ? { ...session, title } : session;
  });
}

// ---------------------------------------------------------------------------

const PROVIDERS: Record<
  string,
  {
    list: (includeSubagents?: boolean) => Promise<string[]>;
    parse: (abs: string, st: fs.Stats) => Promise<ParsedFile | null>;
    parseSession: (abs: string, st: fs.Stats) => Promise<AgentSession | null>;
  }
> = {
  claude: { list: listClaudeFiles, parse: parseClaudeFile, parseSession: parseClaudeSessionHead },
  codex: { list: listCodexFiles, parse: parseCodexFile, parseSession: parseCodexSessionHead },
};

export function supportedAgents(): string[] {
  return Object.keys(PROVIDERS);
}

interface AgentFile {
  abs: string;
  st: fs.Stats;
}

/** Stat and newest-sort transcripts without opening their contents. */
async function listAgentFileEntries(agent: string, sinceMs = 0, includeSubagents = false): Promise<AgentFile[]> {
  const provider = PROVIDERS[agent];
  if (!provider) return [];
  const files = await provider.list(includeSubagents);
  const entries = await Promise.all(
    files.map(async (abs): Promise<AgentFile | null> => {
      try {
        const st = await fs.promises.stat(abs);
        if (!st.isFile() || st.size === 0 || st.mtimeMs < sinceMs) return null;
        return { abs, st };
      } catch {
        return null;
      }
    })
  );
  return entries
    .filter((entry): entry is AgentFile => entry !== null)
    .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || a.abs.localeCompare(b.abs));
}

export async function parseUsageFile(agent: string, abs: string) {
  const st = await fs.promises.stat(abs);
  const source = REMOTE_SOURCES[agent];
  async function* usageLines() {
    for await (const line of fileLines(abs)) {
      if (source.usageKeep.some((pattern) => line.includes(pattern))) yield line;
    }
  }
  return source.parseFull(usageLines(), abs, st.mtimeMs);
}

async function parseFullFile(
  provider: (typeof PROVIDERS)[string],
  { abs, st }: AgentFile
): Promise<ParsedFile | null> {
  const hit = fullCache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
  const key = `${abs}\0${st.mtimeMs}\0${st.size}`;
  const pending = fullInflight.get(key);
  if (pending) return pending;
  const parse = provider
    .parse(abs, st)
    .then((file) => {
      if (!file) return null;
      fullCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, parsed: file });
      sessionCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, session: file.session });
      return file;
    })
    .finally(() => fullInflight.delete(key));
  fullInflight.set(key, parse);
  return parse;
}

async function parseSessionFile(
  provider: (typeof PROVIDERS)[string],
  { abs, st }: AgentFile
): Promise<AgentSession | null> {
  const full = fullCache.get(abs);
  if (full && full.mtimeMs === st.mtimeMs && full.size === st.size) return full.parsed.session;
  const hit = sessionCache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.session;
  const key = `${abs}\0${st.mtimeMs}\0${st.size}`;
  const pending = sessionInflight.get(key);
  if (pending) return pending;
  const parse = provider
    .parseSession(abs, st)
    .then((session) => {
      if (session) sessionCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, session });
      return session;
    })
    .finally(() => sessionInflight.delete(key));
  sessionInflight.set(key, parse);
  return parse;
}

/** Full token parses for usage, limited to files updated in the requested window. */
async function scanAgent(agent: string, sinceMs: number): Promise<ParsedFile[]> {
  const provider = PROVIDERS[agent];
  if (!provider) return [];
  const files = await listAgentFileEntries(agent, sinceMs, true);
  const parsed: ParsedFile[] = [];
  for (const file of files) {
    try {
      const result = await parseFullFile(provider, file);
      if (result) parsed.push(result);
    } catch {
      /* unreadable or deleted mid-scan — skip */
    }
  }
  return parsed;
}

/** Whether `cwd` sits at or below `root` (plain prefix on path segments). */
function underRoot(cwd: string, root: string, sep = path.sep): boolean {
  return cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * One newest-first page for an agent, or null when the agent has no reader.
 * `roots` scopes the list to sessions whose cwd lives under any of the given
 * directories (the history browser passes every worktree root of the current
 * repo). The file cursor advances past non-matching sessions so a scoped page
 * still contains up to `limit` rows without full transcript parsing.
 *
 * Each returned session is also checked against the filesystem: a cwd that no
 * longer exists (a deleted worktree, usually) gets cwdMissing so the client
 * can warn and resume somewhere sensible. Checked per request — the parse
 * cache outlives worktrees.
 */
export async function listAgentSessions(
  agent: string,
  roots: string[] = [],
  cursor = 0,
  requestedLimit = DEFAULT_SESSION_PAGE_SIZE
): Promise<AgentSessionPage> {
  const provider = PROVIDERS[agent];
  if (!provider) return { sessions: null, nextCursor: null };
  const files = await listAgentFileEntries(agent);
  const start = Number.isSafeInteger(cursor) && cursor >= 0 ? Math.min(cursor, files.length) : 0;
  const safeLimit = Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : DEFAULT_SESSION_PAGE_SIZE;
  const limit = Math.max(1, Math.min(MAX_SESSION_PAGE_SIZE, safeLimit));
  const sessions: AgentSession[] = [];
  const ids = new Set<string>();
  let index = start;
  // The cursor counts transcript files, not returned rows. Scoped pages may
  // cheaply inspect more than `limit` file heads to find enough matching cwd's.
  while (index < files.length && sessions.length < limit) {
    const file = files[index++];
    try {
      const session = await parseSessionFile(provider, file);
      if (!session || ids.has(session.sessionId)) continue;
      if (roots.length && (!session.cwd || !roots.some((root) => underRoot(session.cwd!, root)))) continue;
      ids.add(session.sessionId);
      sessions.push(session);
    } catch {
      /* unreadable or deleted mid-scan — skip */
    }
  }
  const exists = new Map<string, boolean>();
  const checked = await Promise.all(
    sessions.map(async (s) => {
      if (!s.cwd) return s;
      let ok = exists.get(s.cwd);
      if (ok === undefined) {
        ok = await fs.promises
          .stat(s.cwd)
          .then((st) => st.isDirectory())
          .catch(() => false);
        exists.set(s.cwd, ok);
      }
      // Copy rather than mutate: the session object lives in the parse cache.
      return ok ? s : { ...s, cwdMissing: true as const };
    })
  );
  return {
    sessions: agent === "codex" ? withCodexTitles(checked, await localCodexTitles()) : checked,
    nextCursor: index < files.length ? String(index) : null,
  };
}

// ---------------------------------------------------------------------------
// remote (SSH panes)
//
// The same history, read from the transcripts on the SSH pane's host. Nothing
// is installed there: one call stats the transcript files, one fetches the
// first lines of a batch of them, and the shared head parsers do the rest.

/** Runs a fixed `sh` script on the remote host with $1… = args (see remoteSh). */
export type RemoteExec = (script: string, args: string[], options?: RemoteShOptions) => Promise<Buffer>;

/** Head bytes read per file on the remote host (only remote CPU; never sent as-is). */
const REMOTE_HEAD_INPUT_BYTES = 4 * 1024 * 1024;
/** String literals are cut to this — past PREVIEW_CHARS even for 3-byte CJK text. */
const REMOTE_STRING_BYTES = 1024;
/** Upper bound on one file's shrunk head. */
const REMOTE_HEAD_OUTPUT_BYTES = 32 * 1024;
/** Per round trip: worst-case output, well under remoteSh's 16 MB cap, and the
 *  length of the file arguments — sshd hands the whole command to the login
 *  shell as one argument, which Linux caps at 128 KB. */
const REMOTE_HEADS_OUTPUT_BUDGET = 8 * 1024 * 1024;
const REMOTE_HEADS_ARGS_BUDGET = 64 * 1024;
/** Heads read per batch while filling a scoped page. */
const REMOTE_SCOPED_BATCH = 120;

const REMOTE_SOURCES: Record<
  string,
  {
    dir: string;
    name: string;
    depth: number;
    accept: (file: string) => boolean;
    /** Only head lines containing one of these are sent back — the ones the parser reads. */
    keep: string[];
    /** Marks the title line to send from near the file's end, if the agent writes one there. */
    titleKeep?: string;
    parse: (lines: string[], abs: string, mtimeMs: number) => Promise<AgentSession | null>;
    /** Lines the full (usage) parser reads, wherever they sit in the file. */
    usageKeep: string[];
    parseFull: (lines: AsyncIterable<string> | Iterable<string>, abs: string, mtimeMs: number) => Promise<ParsedFile | null>;
  }
> = {
  claude: {
    dir: "~/.claude/projects",
    name: "*.jsonl",
    depth: 2,
    accept: isClaudeSessionFile,
    // Most entry types carry cwd/gitBranch; a session may have no user line yet.
    keep: ['"type":"user"', '"type":"summary"', '"worktreeSession"', '"cwd":"'],
    titleKeep: AI_TITLE,
    // The title line, if any, follows the head lines.
    parse: async (lines, abs, mtimeMs) => withClaudeTitle(await parseClaudeHeadLines(lines, abs, mtimeMs), lastAiTitle(lines)),
    // Assistant lines carry the usage and, like every entry, the cwd.
    usageKeep: ['"usage"'],
    parseFull: parseClaudeLines,
  },
  codex: {
    dir: "~/.codex/sessions",
    name: "rollout-*.jsonl",
    depth: 6,
    accept: () => true,
    keep: ['"type":"session_meta"', '"role":"user"', '"type":"user_message"'],
    parse: (lines, _abs, mtimeMs) => parseCodexHeadLines(lines, mtimeMs),
    usageKeep: ['"type":"session_meta"', '"turn_context"', '"total_token_usage"'],
    parseFull: (lines, _abs, mtimeMs) => parseCodexLines(lines, mtimeMs),
  },
};

/** $1 = dir under ~, $2 = name glob, $3 = depth. Prints the dir, then `size/mtime/./rel` lines. */
const REMOTE_FILES_SCRIPT =
  'p=$1; case $p in "~/"*) p=$HOME/${p#"~/"};; esac; cd -- "$p" 2>/dev/null || exit 0; pwd; ' +
  "if stat -c %n / >/dev/null 2>&1; then " +
  "find . -maxdepth \"$3\" -type f -name \"$2\" -exec stat -c '%s/%Y/%n' {} + 2>/dev/null; " +
  "else find . -maxdepth \"$3\" -type f -name \"$2\" -exec stat -f '%z/%m/%N' {} + 2>/dev/null; fi; exit 0";

/**
 * Rewrites JSONL head lines into small ones that still parse: keeps only lines
 * containing a `keep` pattern (`|`-separated), cuts every string literal to
 * `k` bytes without splitting an escape, and stops after `cap` bytes. Recent
 * codex rollouts open with ~150 KB of instructions — this sends ~6 KB instead.
 * Run with LC_ALL=C so lengths are bytes; a UTF-8 character cut at the end of a
 * string decodes as U+FFFD, which cleanPreview drops. split() rather than a
 * string-literal regex: gawk's match() backtracks for minutes on long literals.
 */
const REMOTE_SHRINK_AWK = `
function escaped(s,   n, i) {
  n = 0
  for (i = length(s); i > 0 && substr(s, i, 1) == "\\\\"; i--) n++
  return n % 2
}
function cut(s,   i, u) {
  if (length(s) <= k) return s
  s = substr(s, 1, k)
  u = 0
  for (i = length(s); i > 0 && u < 4 && substr(s, i, 1) ~ /[0-9A-Fa-f]/; i--) u++
  if (i > 1 && u < 4 && substr(s, i, 1) == "u" && escaped(substr(s, 1, i - 1))) s = substr(s, 1, i - 2)
  if (escaped(s)) s = substr(s, 1, length(s) - 1)
  return s
}
function shrink(line,   p, n, i, out, lit) {
  n = split(line, p, "\\"")
  out = p[1]
  for (i = 2; i <= n; ) {
    lit = p[i]
    while (escaped(p[i]) && i < n) {
      i++
      if (length(lit) <= k) lit = lit "\\"" p[i]
    }
    out = out "\\"" cut(lit) "\\""
    i++
    if (i <= n) out = out p[i++]
  }
  return out
}
BEGIN { nkeep = split(keep, pats, "|") }
{
  for (j = 1; j <= nkeep && !index($0, pats[j]); j++);
  if (j > nkeep) next
  line = shrink($0)
  used += length(line) + 1
  if (used > cap) exit
  print line
}`;

/** $1 = line count, $2 = keep patterns, $3 = awk program, $4 = title pattern (or empty), then
 *  files. Each head is introduced by a RS (\036) line naming the file — raw control characters
 *  cannot occur inside JSONL, so the separator is unambiguous. A title pattern adds the last
 *  matching line near the file's end after its head. */
const REMOTE_HEADS_SCRIPT =
  'n=$1; keep=$2; prog=$3; title=$4; shift 4; for f; do printf "\\036%s\\n" "$f"; ' +
  `head -n "$n" < "$f" 2>/dev/null | head -c ${REMOTE_HEAD_INPUT_BYTES} | ` +
  `LC_ALL=C awk -v keep="$keep" -v k=${REMOTE_STRING_BYTES} -v cap=${REMOTE_HEAD_OUTPUT_BYTES} "$prog"; ` +
  `if [ -n "$title" ]; then tail -c ${TITLE_TAIL_BYTES} < "$f" 2>/dev/null | LC_ALL=C grep -F -- "$title" | tail -n 1 | ` +
  `LC_ALL=C awk -v keep="$title" -v k=${REMOTE_STRING_BYTES} -v cap=${REMOTE_STRING_BYTES * 2} "$prog"; fi; done`;

/** String literals in usage lines are cut to this: room for any real cwd, model or id. */
const REMOTE_USAGE_STRING_BYTES = 512;
/** Upper bound on one file's shrunk usage lines (tens of thousands of turns). */
const REMOTE_USAGE_FILE_BYTES = 48 * 1024 * 1024;
/** Raw transcript bytes per round trip — shrunk output is always smaller, so
 *  a multi-file trip stays under REMOTE_USAGE_MAX_BYTES; a larger file goes alone. */
const REMOTE_USAGE_INPUT_BUDGET = 8 * 1024 * 1024;
const REMOTE_USAGE_MAX_BYTES = 64 * 1024 * 1024;
/** Per remote usage command — a shell batch, or one run of the Node worker —
 *  queueing for a channel included. Far above remoteSh's 15 s default: a lone
 *  large file or a slow link takes longer, and a worker run that times out
 *  after finishing some files is restarted on the rest (scanWithWorker). */
const REMOTE_USAGE_TIMEOUT_MS = 90_000;

/** $1 = keep patterns (`|`-separated), $2 = awk program, then files. Whole files, framed like
 *  REMOTE_HEADS_SCRIPT; grep -F (one pattern per line) drops the bulk — tool output, file
 *  contents — fast, so awk only shrinks the lines it keeps. */
const REMOTE_USAGE_SCRIPT =
  "keep=$1; prog=$2; shift 2; pats=$(printf '%s' \"$keep\" | tr '|' '\\n'); " +
  'for f; do printf "\\036%s\\n" "$f"; ' +
  'LC_ALL=C grep -F -- "$pats" < "$f" 2>/dev/null | ' +
  `LC_ALL=C awk -v keep="$keep" -v k=${REMOTE_USAGE_STRING_BYTES} -v cap=${REMOTE_USAGE_FILE_BYTES} "$prog"; done; exit 0`;

/** The end of the host's Codex thread index; nothing when it has none. */
const REMOTE_CODEX_INDEX_SCRIPT =
  `f=$HOME/.codex/session_index.jsonl; if [ -f "$f" ]; then tail -c ${CODEX_INDEX_BYTES} < "$f"; fi; exit 0`;

async function remoteCodexTitles(exec: RemoteExec): Promise<Map<string, string>> {
  return parseCodexTitles((await exec(REMOTE_CODEX_INDEX_SCRIPT, [])).toString("utf8"));
}

/** $@ = directories; prints 1 or 0 per directory, in order. */
const REMOTE_DIRS_SCRIPT = 'for d; do if [ -d "$d" ]; then echo 1; else echo 0; fi; done';

interface RemoteFile {
  abs: string;
  size: number;
  mtimeMs: number;
}

async function listRemoteFiles(exec: RemoteExec, agent: string, includeSubagents = false): Promise<RemoteFile[]> {
  const source = REMOTE_SOURCES[agent];
  const scanSubagents = includeSubagents && agent === "claude";
  const depth = scanSubagents ? 4 : source.depth;
  const out = (await exec(REMOTE_FILES_SCRIPT, [source.dir, source.name, String(depth)])).toString("utf8");
  const [root, ...lines] = out.split("\n");
  if (!root?.startsWith("/")) return [];
  const files: RemoteFile[] = [];
  for (const line of lines) {
    const match = /^(\d+)\/(\d+)\/\.\/(.+)$/.exec(line);
    if (!match) continue;
    const abs = path.posix.join(root, match[3]);
    const size = Number(match[1]);
    const accepted = scanSubagents && match[3].split("/").length > source.depth
      ? isClaudeSubagentFile(abs)
      : source.accept(abs);
    if (size === 0 || !accepted) continue;
    files.push({ abs, size, mtimeMs: Number(match[2]) * 1000 });
  }
  return files.sort(compareHistoryFiles);
}

function compareHistoryFiles(a: RemoteFile, b: Pick<RemoteFile, "mtimeMs" | "abs">) {
  return b.mtimeMs - a.mtimeMs || a.abs.localeCompare(b.abs);
}

// The picker and tmux labels can share one SSH command. Each reader owns
// its subscription; only the last cancellation can stop the command.
function metadataCache<T>() {
  const cache = new Map<string, {
    value: Promise<T>; until: number; controller: AbortController; readers: number;
  }>();
  return {
    async get(key: string, signal: AbortSignal | undefined, load: (signal: AbortSignal) => Promise<T>) {
      signal?.throwIfAborted();
      let entry = cache.get(key);
      if (!entry || entry.until <= Date.now()) {
        const controller = new AbortController();
        const value = load(controller.signal);
        entry = { value, controller, until: Infinity, readers: 0 };
        cache.set(key, entry);
        if (cache.size > 32) cache.delete(cache.keys().next().value!);
        const created = entry;
        void value.then(
          () => { created.until = Date.now() + 10_000; },
          () => { if (cache.get(key) === created) cache.delete(key); },
        );
      }
      const shared = entry;
      shared.readers++;
      const cancelled = Promise.withResolvers<never>();
      const onAbort = () => cancelled.reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await Promise.race([shared.value, cancelled.promise]);
      } finally {
        signal?.removeEventListener("abort", onAbort);
        if (--shared.readers === 0 && shared.until === Infinity) {
          if (cache.get(key) === shared) cache.delete(key);
          shared.controller.abort();
        }
      }
    },
    invalidate(key: string) { cache.delete(key); },
  };
}
const historyFiles = metadataCache<RemoteFile[]>();
const historyTitles = metadataCache<Map<string, string>>();

// Usage and deletion always enumerate fresh files. Only interactive remote
// reads use the short-lived listing and title index.
function historyReader(exec: RemoteExec, host: string, agent: string, cached: boolean, signal?: AbortSignal) {
  const shared = (signal: AbortSignal): RemoteExec => (script, args) => exec(script, args, { signal });
  return {
    files: () => cached
      ? historyFiles.get(`${host}\0${agent}`, signal, (s) => listRemoteFiles(shared(s), agent))
      : listRemoteFiles(exec, agent),
    titles: () => cached
      ? historyTitles.get(host, signal, (s) => remoteCodexTitles(shared(s)))
      : remoteCodexTitles(exec),
  };
}

// A refreshed listing can gain or lose files before the cursor. Resume after
// the last sort key even when that file was deleted. Older clients use offsets.
function historyStart(files: RemoteFile[], cursor: number | string): number {
  const offset = Number(cursor);
  if (Number.isSafeInteger(offset) && offset >= 0) return Math.min(offset, files.length);
  const match = /^(\d+):(.+)$/.exec(String(cursor));
  if (!match) return 0;
  const anchor = { mtimeMs: Number(match[1]), abs: match[2] };
  let low = 0, high = files.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (compareHistoryFiles(files[mid], anchor) <= 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Bound both estimated bytes and shell argument length. Oversized files travel alone. */
function* remoteFileBatches(files: RemoteFile[], byteBudget: number, byteCost: (file: RemoteFile) => number) {
  for (let i = 0; i < files.length; ) {
    const chunkFiles: RemoteFile[] = [];
    let remaining = byteBudget;
    let args = REMOTE_HEADS_ARGS_BUDGET;
    for (; i < files.length; i++) {
      const cost = byteCost(files[i]);
      const argCost = files[i].abs.length + 3;
      if (chunkFiles.length && (cost > remaining || argCost > args)) break;
      chunkFiles.push(files[i]);
      remaining -= cost;
      args -= argCost;
    }
    yield chunkFiles;
  }
}

/** Shrunk head lines for each file, keyed by path — split into round trips that stay within budget. */
async function remoteHeads(exec: RemoteExec, keep: string[], files: RemoteFile[], titleKeep = ""): Promise<Map<string, string[]>> {
  const heads = new Map<string, string[]>();
  const headCost = (file: RemoteFile) =>
    Math.min(file.size, REMOTE_HEAD_OUTPUT_BYTES + REMOTE_STRING_BYTES * 2) + file.abs.length + 2;
  for (const chunkFiles of remoteFileBatches(files, REMOTE_HEADS_OUTPUT_BUDGET, headCost)) {
    const argv = [String(HEAD_LINES), keep.join("|"), REMOTE_SHRINK_AWK, titleKeep, ...chunkFiles.map((f) => f.abs)];
    const out = (await exec(REMOTE_HEADS_SCRIPT, argv)).toString("utf8");
    for (const chunk of out.split("\x1e").slice(1)) {
      const [file, ...lines] = chunk.split("\n");
      heads.set(file, lines);
    }
  }
  return heads;
}

function cachedRemoteHead(hostKey: string, file: RemoteFile) {
  const entry = sessionCache.get(`${hostKey}\0${file.abs}`);
  return entry && entry.mtimeMs === file.mtimeMs && entry.size === file.size ? entry : undefined;
}

/**
 * Each file's parsed session (null when it is not one), from the head cache
 * where the file is unchanged, else from one round trip per batch of heads.
 * `hostKey` keeps a host's transcripts apart from other machines' in the cache.
 */
async function remoteSessions(
  exec: RemoteExec,
  hostKey: string,
  source: (typeof REMOTE_SOURCES)[string],
  files: RemoteFile[],
): Promise<Map<string, AgentSession | null>> {
  const cacheKey = (abs: string) => `${hostKey}\0${abs}`;
  const missing = files.filter((file) => !cachedRemoteHead(hostKey, file));
  const heads = missing.length ? await remoteHeads(exec, source.keep, missing, source.titleKeep) : new Map<string, string[]>();
  const result = new Map<string, AgentSession | null>();
  for (const file of files) {
    let session = cachedRemoteHead(hostKey, file)?.session ?? null;
    const lines = heads.get(file.abs);
    if (lines) {
      session = await source.parse(lines, file.abs, file.mtimeMs);
      if (session || lines.some(Boolean)) sessionCache.set(cacheKey(file.abs), { mtimeMs: file.mtimeMs, size: file.size, session });
    }
    result.set(file.abs, session);
  }
  return result;
}

/**
 * listAgentSessions for an SSH pane's host. `hostKey` keeps that host's
 * transcripts apart from this machine's (and other hosts') in the head cache.
 */
export async function listRemoteAgentSessions(
  exec: RemoteExec,
  hostKey: string,
  agent: string,
  roots: string[] = [],
  cursor: number | string = 0,
  requestedLimit = DEFAULT_SESSION_PAGE_SIZE,
  { progressive = false, signal }: { progressive?: boolean; signal?: AbortSignal } = {},
): Promise<AgentSessionPage> {
  const source = REMOTE_SOURCES[agent];
  if (!source) return { sessions: null, nextCursor: null };
  const reader = historyReader(exec, hostKey, agent, progressive, signal);
  const files = await reader.files();
  const start = historyStart(files, cursor);
  const safeLimit = Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : DEFAULT_SESSION_PAGE_SIZE;
  const limit = Math.max(1, Math.min(MAX_SESSION_PAGE_SIZE, safeLimit));
  // Charge only uncached heads. Warm pages can scan the whole in-memory
  // index, while a cold first response never waits for hundreds of files.
  let budget = progressive ? (start === 0 ? DEFAULT_SESSION_PAGE_SIZE : REMOTE_SCOPED_BATCH) : Infinity;
  const sessions: AgentSession[] = [];
  const ids = new Set<string>();
  let index = start;
  while (index < files.length && sessions.length < limit) {
    let end = index;
    const batchSize = roots.length && index > 0 ? REMOTE_SCOPED_BATCH : limit;
    while (end < files.length && end - index < batchSize) {
      if (!cachedRemoteHead(hostKey, files[end])) {
        if (!budget) break;
        budget--;
      }
      end++;
    }
    if (end === index) break;
    const batch = files.slice(index, end);
    const parsed = await remoteSessions(exec, hostKey, source, batch);
    for (const file of batch) {
      index++;
      const session = parsed.get(file.abs) ?? null;
      if (!session || ids.has(session.sessionId)) continue;
      if (roots.length && (!session.cwd || !roots.some((root) => underRoot(session!.cwd!, root, "/")))) continue;
      ids.add(session.sessionId);
      sessions.push(session);
      if (sessions.length >= limit) break;
    }
  }
  const dirs = [...new Set(sessions.flatMap((s) => (s.cwd ? [s.cwd] : [])))];
  const [flags, titles] = await Promise.all([
    dirs.length ? exec(REMOTE_DIRS_SCRIPT, dirs).then((out) => out.toString("utf8").split("\n")) : [],
    agent === "codex" && sessions.length ? reader.titles() : null,
  ]);
  const exists = new Map(dirs.map((d, i) => [d, flags[i] === "1"]));
  const checked = sessions.map((s) => (!s.cwd || exists.get(s.cwd) ? s : { ...s, cwdMissing: true as const }));
  const last = files[index - 1];
  return {
    sessions: titles ? withCodexTitles(checked, titles) : checked,
    nextCursor: index >= files.length ? null : progressive ? `${last.mtimeMs}:${last.abs}` : String(index),
  };
}

/** The conversation ID in a transcript's file name (Claude's `<id>.jsonl`, Codex's `rollout-…-<id>.jsonl`). */
const TRANSCRIPT_ID = new RegExp(`(${UUID_PATTERN})\\.jsonl$`, "i");

/**
 * The parsed heads of specific conversations on an SSH host, keyed by ID —
 * what a running tmux session shows in place of its generated name. Files are
 * matched by the ID in their name, so only those heads cross the link.
 */
export async function remoteAgentSessionsById(
  exec: RemoteExec,
  hostKey: string,
  agent: string,
  ids: string[],
  signal?: AbortSignal,
): Promise<Map<string, AgentSession>> {
  const result = new Map<string, AgentSession>();
  const source = REMOTE_SOURCES[agent];
  const wanted = new Set(ids.map((id) => id.toLowerCase()));
  if (!source || !wanted.size) return result;
  const idOf = (abs: string) => TRANSCRIPT_ID.exec(abs)?.[1].toLowerCase() ?? "";
  const reader = historyReader(exec, hostKey, agent, hostKey !== "local", signal);
  const files = (await reader.files()).filter((f) => wanted.has(idOf(f.abs)));
  const parsed = await remoteSessions(exec, hostKey, source, files);
  // Files are newest first; the first session found for an ID wins.
  for (const file of files) {
    const session = parsed.get(file.abs);
    if (session && !result.has(idOf(file.abs))) result.set(idOf(file.abs), session);
  }
  if (agent === "codex" && result.size) {
    const titles = await reader.titles();
    for (const [id, session] of result) result.set(id, withCodexTitles([session], titles)[0]);
  }
  return result;
}

// ---------------------------------------------------------------------------
// deleting a conversation
//
// The transcript is found by ID in the same listing the history reads, never
// from a path the client sends, and one written to recently is refused: it
// may belong to an agent still running, in a pane or anywhere else. Claude
// keeps a conversation's tool output and subagents in a folder named like its
// transcript, which goes with it; the agents' own housekeeping elsewhere
// (Claude's file history, Codex's thread index) is left to them.

/** Written to within this long, a conversation may still be running. */
const DELETE_QUIET_MS = 2 * 60_000;

function deletable(agent: string, sessionId: string, files: { abs: string; mtimeMs: number }[]) {
  if (!REMOTE_SOURCES[agent]) throw new Error("This agent's sessions cannot be deleted");
  const id = sessionId.toLowerCase();
  const matches = files.filter((f) => TRANSCRIPT_ID.exec(f.abs)?.[1].toLowerCase() === id);
  if (!matches.length) throw new Error("Session not found");
  if (matches.some((f) => Date.now() - f.mtimeMs < DELETE_QUIET_MS)) {
    throw new Error("This session was active in the last 2 minutes and may still be running");
  }
  // Claude's sibling folder is `<id>/` beside `<id>.jsonl`; Codex has none.
  return matches.map((f) => ({ abs: f.abs, dir: agent === "claude" ? f.abs.slice(0, -".jsonl".length) : null }));
}

/** Delete one of this machine's conversations, by ID. */
export async function deleteAgentSession(agent: string, sessionId: string): Promise<void> {
  const files = await listAgentFileEntries(agent);
  const targets = deletable(agent, sessionId, files.map((f) => ({ abs: f.abs, mtimeMs: f.st.mtimeMs })));
  for (const { abs, dir } of targets) {
    await fs.promises.rm(abs, { force: true });
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true });
    sessionCache.delete(abs);
    fullCache.delete(abs);
  }
}

/** $1 = transcript, $2 = its folder (or empty). */
const REMOTE_DELETE_SCRIPT = 'rm -f -- "$1" || exit 1; if [ -n "$2" ]; then rm -rf -- "$2" || exit 1; fi';

/** Delete one of an SSH host's conversations, by ID. */
export async function deleteRemoteAgentSession(exec: RemoteExec, hostKey: string, agent: string, sessionId: string): Promise<void> {
  if (!REMOTE_SOURCES[agent]) throw new Error("This agent's sessions cannot be deleted");
  const targets = deletable(agent, sessionId, await listRemoteFiles(exec, agent));
  for (const { abs, dir } of targets) {
    await exec(REMOTE_DELETE_SCRIPT, [abs, dir ?? ""]);
    historyFiles.invalidate(`${hostKey}\0${agent}`);
    sessionCache.delete(`${hostKey}\0${abs}`);
  }
}

/** How far back (in calendar days, today included) usage can be requested. */
export const USAGE_MAX_DAYS = 366;

/** A real local calendar date in YYYY-MM-DD form (rejects 2026-02-30 etc.). */
function isUsageDate(value?: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(year, month - 1, day);
  return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day;
}

function usageWindow(now: Date): { oldest: string; today: string } {
  const today = localDate(now.toISOString())!;
  const oldest = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (USAGE_MAX_DAYS - 1)).toISOString())!;
  return { oldest, today };
}

/**
 * Validate a requested local date and cap it to a rolling USAGE_MAX_DAYS window.
 * Missing/invalid/future values intentionally fall back to today.
 */
export function normalizeUsageSince(requested?: string | null, now = new Date()): string {
  const { oldest, today } = usageWindow(now);
  if (!isUsageDate(requested) || requested > today) return today;
  return requested < oldest ? oldest : requested;
}

/**
 * The inclusive [since, until] to report.
 *
 * Since-only requests (older clients, and the presets) keep the original
 * contract exactly: `since` goes through normalizeUsageSince (missing,
 * invalid or future → today; older → clamped) and the range runs to today.
 *
 * With an explicit valid `until`, the requested range is intersected with the
 * supported window (oldest..today), and null is returned when that is empty —
 * a range wholly before the window or in the future, or an inverted one —
 * so it reports nothing instead of the window's newer usage.
 */
export function normalizeUsageRange(
  requestedSince?: string | null,
  requestedUntil?: string | null,
  now = new Date(),
): { since: string; until: string } | null {
  const { oldest, today } = usageWindow(now);
  if (!isUsageDate(requestedUntil)) return { since: normalizeUsageSince(requestedSince, now), until: today };
  const from = isUsageDate(requestedSince) ? requestedSince : today;
  const since = from < oldest ? oldest : from;
  const until = requestedUntil > today ? today : requestedUntil;
  return since <= until ? { since, until } : null;
}

function localDateStart(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year, month - 1, day).getTime();
}

function mergeUsage(
  merged: Map<string, AgentUsageRow>,
  agent: string,
  files: ParsedFile[],
  since: string,
  until: string,
): void {
  // Prefer the main transcript's attribution when a subagent copied its messages.
  if (agent === "claude") {
    files.sort((a, b) => Number(CLAUDE_SESSION_ID.test(b.session.sessionId)) - Number(CLAUDE_SESSION_ID.test(a.session.sessionId)));
  }
  const seen = new Set<string>();
  for (const file of files) {
    const project = file.session.cwd;
    for (const b of file.usage) {
      if (b.date < since || b.date > until) continue;
      if (b.requestKey) {
        if (seen.has(b.requestKey)) continue;
        seen.add(b.requestKey);
      }
      const key = `${agent}|${project ?? ""}|${b.date}|${b.model}`;
      let row = merged.get(key);
      if (!row) {
        row = {
          agent,
          project,
          date: b.date,
          model: b.model,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
        };
        merged.set(key, row);
      }
      row.input += b.input;
      row.output += b.output;
      row.cacheRead += b.cacheRead;
      row.cacheWrite += b.cacheWrite;
      row.cacheWrite1h += b.cacheWrite1h;
    }
  }
}

/** Daily usage merged by agent/project/date/model inside the bounded range. */
export async function listAgentUsage(
  requestedSince?: string | null,
  requestedUntil?: string | null,
): Promise<AgentUsageRow[]> {
  const range = normalizeUsageRange(requestedSince, requestedUntil);
  if (!range) return [];
  const { since, until } = range;
  const sinceMs = localDateStart(since);
  const merged = new Map<string, AgentUsageRow>();
  for (const agent of supportedAgents()) mergeUsage(merged, agent, await scanAgent(agent, sinceMs), since, until);
  return [...merged.values()].sort((a, b) => a.date.localeCompare(b.date));
}

declare const __TERMANY_VERSION__: string;
let workerSource: Promise<string> | undefined;

async function loadUsageWorker(): Promise<string> {
  if (typeof __TERMANY_VERSION__ !== "undefined") {
    return fs.promises.readFile(path.join(__dirname, "usage-worker.cjs"), "utf8");
  }
  // Development runs TypeScript directly. A non-literal specifier keeps the
  // dev-only builder (and esbuild) out of every bundle.
  const builder = "./usageWorkerSource.js";
  const { buildUsageWorker } = await import(builder);
  return buildUsageWorker();
}

/** $1 = worker source, $2 = time zone; the worker reads its manifest on stdin.
 *  Non-interactive SSH shells rarely have a version manager's PATH, so the
 *  usual install locations are tried too. Prints `no-node` when none is >= 16. */
const REMOTE_PARSE_SCRIPT =
  'worker=$1; zone=$2; ' +
  'for n in node /usr/local/bin/node /opt/homebrew/bin/node "$HOME"/.volta/bin/node ' +
  '"$HOME"/.asdf/shims/node "$HOME"/.nodenv/shims/node "$HOME"/.nvm/versions/node/*/bin/node ' +
  '"$HOME"/.local/share/fnm/node-versions/*/installation/bin/node ' +
  '"$HOME/Library/Application Support/fnm"/node-versions/*/installation/bin/node; do ' +
  'v=$("$n" --version 2>/dev/null) || continue; v=${v#v}; v=${v%%.*}; ' +
  '[ "$v" -ge 16 ] 2>/dev/null || continue; TZ="$zone" exec "$n" -e "$worker"; done; ' +
  'printf "no-node\\n"';

/** Takes a finished file off the scan, caching its usage; null when it vanished or was unreadable. */
type AcceptUsage = (abs: string, result: ParsedFile | null) => void;

async function readShellUsage(exec: RemoteExec, agent: string, files: RemoteFile[], accept: AcceptUsage): Promise<void> {
  const source = REMOTE_SOURCES[agent];
  for (const chunkFiles of remoteFileBatches(files, REMOTE_USAGE_INPUT_BUDGET, (file) => file.size)) {
    const paths = chunkFiles.map((f) => f.abs);
    const options = { maxBytes: REMOTE_USAGE_MAX_BYTES, timeoutMs: REMOTE_USAGE_TIMEOUT_MS };
    const argv = [source.usageKeep.join("|"), REMOTE_SHRINK_AWK, ...paths];
    const out = (await exec(REMOTE_USAGE_SCRIPT, argv, options)).toString();
    const metadata = new Map(chunkFiles.map((file) => [file.abs, file]));
    for (const chunk of out.split("\x1e").slice(1)) {
      const [abs, ...lines] = chunk.split("\n");
      const file = metadata.get(abs);
      if (file) accept(abs, await source.parseFull(lines, abs, file.mtimeMs));
    }
  }
}

/** Calls `onLine` for each complete line of a byte stream. Rejects any line,
 *  finished or not, longer than `maxLine` bytes before buffering it whole.
 *  `partial` is true while an unfinished line is held. Exported for tests. */
export function lineSplitter(maxLine: number, onLine: (line: string) => void) {
  let pieces: Buffer[] = [];
  let held = 0;
  const hold = (piece: Buffer) => {
    held += piece.length;
    if (held > maxLine) throw new Error("remote usage record too large");
    pieces.push(piece);
  };
  return {
    write(chunk: Buffer) {
      let start = 0;
      for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
        hold(chunk.subarray(start, newline));
        const line = Buffer.concat(pieces, held).toString("utf8");
        pieces = [];
        held = 0;
        start = newline + 1;
        onLine(line);
      }
      if (start < chunk.length) hold(chunk.subarray(start));
    },
    get partial() {
      return held > 0;
    },
  };
}

/** Files a scan still has to read, keyed by path. `accept` takes each off as
 *  it finishes, so the map alone tracks progress, duplicates and completion. */
type MissingUsage = Map<string, { agent: string }>;

/**
 * One Node process on the host parses every `missing` file (sent on stdin as
 * [agent, path] pairs) and prints one JSON record per file as it finishes, so
 * each reaches `accept` (and the cache) at once; a record for a file not
 * missing makes `accept` throw. Resolves false when the host has no usable
 * Node; rejects when the scan stops before every file is reported.
 */
async function readWorkerUsage(exec: RemoteExec, missing: MissingUsage, accept: AcceptUsage): Promise<boolean> {
  workerSource ??= loadUsageWorker();
  let noNode = false;
  const lines = lineSplitter(REMOTE_USAGE_MAX_BYTES, (line) => {
    if (line === "no-node") {
      noNode = true;
      return;
    }
    const [abs, result] = JSON.parse(line);
    accept(abs, result);
  });
  await exec(REMOTE_PARSE_SCRIPT, [await workerSource, Intl.DateTimeFormat().resolvedOptions().timeZone], {
    input: JSON.stringify([...missing].map(([abs, { agent }]) => [agent, abs])),
    timeoutMs: REMOTE_USAGE_TIMEOUT_MS,
    maxBytes: Infinity, // lineSplitter bounds each record and releases it at once.
    onStdout: lines.write,
  });
  if (noNode) return false;
  if (lines.partial || missing.size) throw new Error("incomplete remote usage response");
  return true;
}

/**
 * Scans the `missing` files with the host's Node. A scan that times out after
 * finishing some files restarts on the rest, so a large first scan completes
 * without the user retrying; one that times out with no progress rejects.
 * Resolves false when the shell reader should take what is left: the host has
 * no Node, or the worker failed some other way.
 */
async function scanWithWorker(exec: RemoteExec, missing: MissingUsage, accept: AcceptUsage): Promise<boolean> {
  while (missing.size) {
    const before = missing.size;
    try {
      return await readWorkerUsage(exec, missing, accept);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT") {
        console.warn(`[usage] remote worker failed, using the shell reader: ${(error as Error).message}`);
        return false;
      }
      if (missing.size === before) throw error;
    }
  }
  return true;
}

/**
 * Usage for an SSH pane. Remote Node hosts send per-file usage, including
 * request IDs for cross-file deduplication. Results are cached per
 * `hostKey` + path + mtime/size, so a refresh only re-reads what changed.
 */
export async function listRemoteAgentUsage(
  exec: RemoteExec,
  hostKey: string,
  requestedSince?: string | null,
  requestedUntil?: string | null,
): Promise<AgentUsageRow[]> {
  const range = normalizeUsageRange(requestedSince, requestedUntil);
  if (!range) return [];
  const { since, until } = range;
  const sinceMs = localDateStart(since);
  const merged = new Map<string, AgentUsageRow>();
  const groups = new Map<string, RemoteFile[]>();
  // Files this request still has to read; results are this request's own, as
  // an overlapping request may replace a cache entry while this one reads.
  const missing = new Map<string, { agent: string; file: RemoteFile }>();
  const results = new Map<string, ParsedFile>();
  const cacheKey = (abs: string) => `${hostKey}\0${abs}`;
  for (const agent of Object.keys(REMOTE_SOURCES)) {
    const files = (await listRemoteFiles(exec, agent, true)).filter((f) => f.mtimeMs >= sinceMs);
    groups.set(agent, files);
    for (const file of files) {
      const hit = fullCache.get(cacheKey(file.abs));
      if (hit && hit.mtimeMs === file.mtimeMs && hit.size === file.size) results.set(file.abs, hit.parsed);
      else missing.set(file.abs, { agent, file });
    }
  }
  const accept: AcceptUsage = (abs, parsed) => {
    const entry = missing.get(abs);
    if (!entry) throw new Error("unexpected remote usage record"); // unrequested, or a duplicate
    missing.delete(abs);
    if (!parsed) return; // Not cached: a vanished or unreadable file is retried next time.
    results.set(abs, parsed);
    fullCache.set(cacheKey(abs), { mtimeMs: entry.file.mtimeMs, size: entry.file.size, parsed });
  };
  if (!(await scanWithWorker(exec, missing, accept))) {
    for (const [agent, files] of groups) {
      await readShellUsage(exec, agent, files.filter((f) => missing.has(f.abs)), accept);
    }
  }
  for (const [agent, files] of groups) {
    mergeUsage(merged, agent, files.flatMap((f) => results.get(f.abs) ?? []), since, until);
  }
  return [...merged.values()].sort((a, b) => a.date.localeCompare(b.date));
}
