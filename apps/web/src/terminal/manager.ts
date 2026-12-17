import type { Pane, TreeNode } from "../state/store";
import { installCodexSelection } from "./codexSelection";
import { WebSocketBackend, restoreTerminalSnapshot, STALE_MODE_RESET, type ITerminalBackend, type TerminalSnapshot } from "@termany/core";
import { getLanguage, translate } from "../i18n";
import { loadFontConfig } from "../font-config";
import { CanvasAddon } from "@xterm/addon-canvas";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { loadAgentConfigs } from "../agents";
import { apiUrl } from "../api";
import { writeClipboard } from "../clipboard";
import { cutKeystrokes } from "./cutSelection";
import { PasteUndo, textBeforeCursor } from "./pasteUndo";
import { applyTextInputProps } from "../textInputProps";
import { DemoBackend, demoInteracted, isDemo } from "../demo";
import { ACTIONS, loadKeybindings, matchChord } from "../keybindings";
import {
  agentConfirmationPromptVisible,
  agentInputPromptVisible,
  screenSignature,
  shellPromptVisible,
} from "./agentActivityPrompt";
import {
  AgentIdleWatcher,
  type AgentScreenTransition,
} from "./agentIdleWatcher";
import { completionRead } from "./agentCompletion";
import { readAgentScreen } from "./agentScreenView";
import { WheelLineAccumulator } from "./wheelScroll";
import { SYMBOLS_FONT_FAMILY, withSymbolsFallback } from "./fonts";
import { registerLocalPathLinks } from "./localLinks";
import { registerOsc52 } from "./osc52";
import {
  MAX_AUTO_RESTARTS,
  RESTART_HEALTHY_MS,
  shellExitDisposition,
  sshExitDisposition,
  tmuxReconnectDelay,
} from "./shellExit";
import { SHIFT_ENTER_DATA, isShiftEnterNewline } from "./shiftEnter";
import { forgetSessionUrls, noteSessionOutput } from "./servedUrls";
import { registerWebLinks } from "./webLinks";
import { fixWebkitGtkImeComposition } from "./webkitGtkIme";
import { createGlyphAtlasRepairer, onAtlasPagesMerged } from "./glyphAtlas";
import { isMacWebKit } from "./rendererPlatform";
import {
  defaultColorQueryMask,
  filterDefaultColorReplies,
  isCodexStartupDefaultColorProbe,
} from "./defaultColorProbe";

/**
 * The terminal session registry.
 *
 * Each pane maps to ONE Session that lives here, OUTSIDE React, so its shell and
 * scrollback survive being backgrounded (Wave / VS Code do the same).
 *
 * IMPORTANT: a Terminal must be `open()`ed into an element that is already in the
 * document — opening into a detached node leaves the renderer mis-initialised and
 * nothing paints but the cursor. So we create everything in getSession() but defer
 * open() to attachSession(), once the host is mounted.
 */

const WS_URL = import.meta.env.VITE_PTY_URL ?? "ws://localhost:5174";

export interface Session {
  el: HTMLDivElement;
  term: Terminal;
  pasteUndo: PasteUndo;
  fit: FitAddon;
  search: SearchAddon;
  backend: ITerminalBackend;
  opened: boolean;
  restoring: boolean;
  followOutput: boolean;
  bottomFramePending: boolean;
  /** Absolute buffer row held in view after the user scrolls away from live output. */
  lockedViewportY: number | null;
  manualScrollUntil: number;
  /** Fractional wheel rows carried between trackpad events. */
  wheel: WheelLineAccumulator;
  spawnedAt: number;
  restartAttempts: number;
  /** A remote SSH process exited and is waiting for explicit reconnection. */
  ended: boolean;
  /** Start a replacement backend after an ended remote session is selected. */
  restart?: () => void;
  /** Pending automatic reattach of a tmux session after its connection drops. */
  reconnectTimer: number | null;
  /** Consecutive automatic reattach attempts, for backoff. */
  reconnectAttempts: number;
  /** Sized by prestartSession before the terminal opened. */
  presized: boolean;
  connectionState?: "connecting" | "connected" | "disconnected";
  /** Increments for every PTY output chunk, including in-place TUI redraws. */
  contentVersion: number;
  /** Set when this session's shell is an OpenSSH destination. */
  sshTarget?: string;
  tmuxSession?: string;
  /** Recent PTY output used to recognize Codex's compact startup probe. */
  defaultColorProbeTail: string;
  /** OSC 10/11 replies withheld from a one-shot Codex palette probe. */
  blockedDefaultColorReplies: number;
  blockedDefaultColorRepliesUntil: number;
}

/**
 * How long after a wheel gesture only the user may change follow mode.
 * Output-driven TUI redraws also move xterm's viewport and emit onScroll;
 * inside this window those events are not mistaken for the reader scrolling,
 * and the bottom is not re-pinned under someone who is still scrolling.
 *
 * Output itself is never held back: wheel scrolling goes through
 * `term.scrollLines()` (see wheelScroll.ts), which updates xterm's buffer
 * position synchronously, so there is no window in which a write can pull the
 * reader back down.
 */
const MANUAL_SCROLL_COOLDOWN_MS = 500;

/** Record the user's scroll position as the follow / lock state. */
function captureUserScroll(session: Session) {
  const state = readScrollState(session.term);
  session.followOutput = state.atBottom;
  session.lockedViewportY = state.atBottom ? null : session.term.buffer.active.viewportY;
}

export function noteManualScroll(id: string) {
  const session = sessions.get(id);
  if (!session) return;
  session.manualScrollUntil = Date.now() + MANUAL_SCROLL_COOLDOWN_MS;
  captureUserScroll(session);
  notifyScrollState(id);
}

/**
 * Wheel scrolling of the normal buffer, done synchronously in rows. Returns
 * false (consumed) when the terminal scrolled, true to let xterm do its default
 * handling: alternate-screen arrow-key emulation, horizontal/shift scrolling,
 * or bubbling to the page at the scrollback's ends.
 */
function handleWheelScroll(id: string, ev: WheelEvent): boolean {
  const session = sessions.get(id);
  if (!session) return true;
  const term = session.term;
  const buf = term.buffer.active;
  // xterm also calls this on its mouse-reporting path; an app that asked for
  // mouse events must keep receiving the wheel.
  if (term.modes.mouseTrackingMode !== "none") return true;
  if (ev.shiftKey || ev.deltaY === 0 || buf.type !== "normal" || buf.baseY === 0) return true;
  const rowHeight = rendererCellSize(term)?.height ?? 0;
  if (!(rowHeight > 0)) return true;
  const lines = session.wheel.lines(ev, {
    rowHeight,
    rows: term.rows,
    sensitivity: term.options.scrollSensitivity,
    fastSensitivity: term.options.fastScrollSensitivity,
  });
  const atEdge = lines < 0 ? buf.viewportY <= 0 : buf.viewportY >= buf.baseY;
  if (lines !== 0 && atEdge) {
    session.wheel.reset();
    return true;
  }
  if (ev.cancelable) ev.preventDefault();
  session.manualScrollUntil = Date.now() + MANUAL_SCROLL_COOLDOWN_MS;
  if (lines !== 0) term.scrollLines(lines);
  captureUserScroll(session);
  notifyScrollState(id);
  return false;
}

function finishSessionWrite(id: string) {
  const session = sessions.get(id);
  if (!session) return;
  flushShellReadyCommands(id);
  completeAgentActivityIfIdle(id);
  if (session.followOutput && Date.now() >= session.manualScrollUntil) {
    settleSessionAtBottom(id);
    return;
  }
  // A TUI can move xterm's viewport while repainting even though the user has
  // deliberately scrolled away from the live edge. Restore the user's buffer
  // row after every parsed write; term.write callbacks run before the render,
  // so this does not create a visible snap down and back up.
  if (session.lockedViewportY !== null) {
    session.term.scrollToLine(Math.min(session.lockedViewportY, session.term.buffer.active.baseY));
  }
  notifyScrollState(id);
}

function writeSessionData(id: string, data: string) {
  const session = sessions.get(id);
  if (!session) return;
  session.term.write(data, () => finishSessionWrite(id));
}

export type TerminalScrollState = {
  hasOverflow: boolean;
  atTop: boolean;
  atBottom: boolean;
};

const sessions = new Map<string, Session>();

/**
 * Every pane's WebGL renderer shares one glyph texture atlas but keeps its own
 * GPU copy of it, and the atlas silently re-indexes its pages when it merges
 * them — leaving idle panes drawing with coordinates their texture no longer
 * matches. See glyphAtlas.ts; this puts all of them back in sync.
 */
const glyphAtlasRepairer = createGlyphAtlasRepairer({
  terminals: () => [...sessions.values()].filter((s) => s.opened).map((s) => s.term),
});

// A pane may keep a local shell and several SSH shells alive simultaneously.
// Only one is mounted, but switching does not tear down the others.
const activeSessionByPane = new Map<string, string>();
const sessionIdsByPane = new Map<string, Set<string>>();
const pendingCommands = new Map<string, string[]>();
type ShellCommand = string | { resume: string };
const shellReadyCommands = new Map<string, ShellCommand[]>();
const scrollListeners = new Map<string, Set<(state: TerminalScrollState) => void>>();
const connectionStatusListeners = new Set<() => void>();
const SSH_EXIT_EVENT = "termany:ssh-session-exited";
const SHELL_EXIT_EVENT = "termany:shell-session-exited";

function notifyConnectionStatus() {
  for (const listener of connectionStatusListeners) listener();
}

export function subscribeTerminalConnectionStatus(listener: () => void): () => void {
  connectionStatusListeners.add(listener);
  return () => connectionStatusListeners.delete(listener);
}

export function terminalConnectionStatus(
  paneId: string,
  sshTarget: string
): "idle" | "connecting" | "connected" | "disconnected" {
  return sessions.get(terminalSessionId(paneId, sshTarget))?.connectionState ?? "idle";
}

export function subscribeSshNaturalExit(paneId: string, listener: (exit: { sshTarget?: string; tmuxSession?: string }) => void | Promise<void>): () => void {
  const onExit = (event: Event) => {
    const detail = (event as CustomEvent<{ paneId: string; sshTarget?: string; tmuxSession?: string }>).detail;
    if (detail?.paneId !== paneId) return;
    Promise.resolve(listener(detail)).catch(error => {
      const session = sessions.get(terminalSessionId(paneId, detail.sshTarget));
      session?.term.write(`\r\n[${error instanceof Error ? error.message : String(error)}]\r\n`);
    });
  };
  window.addEventListener(SSH_EXIT_EVENT, onExit);
  return () => window.removeEventListener(SSH_EXIT_EVENT, onExit);
}

/**
 * A local shell ended deliberately and its pane should go away with it.
 *
 * Global rather than per-pane (unlike the SSH hook above): the pane whose shell
 * exited may be sitting in a backgrounded tab with no mounted component to hear
 * about it, and it still needs to close. The store can't be imported here — it
 * already imports this module — so App owns the listener.
 */
export function subscribeShellNaturalExit(listener: (paneId: string) => void): () => void {
  const onExit = (event: Event) => {
    const paneId = (event as CustomEvent<{ paneId: string }>).detail?.paneId;
    if (paneId) listener(paneId);
  };
  window.addEventListener(SHELL_EXIT_EVENT, onExit);
  return () => window.removeEventListener(SHELL_EXIT_EVENT, onExit);
}

export function terminalSessionId(paneId: string, sshTarget?: string): string {
  return sshTarget ? `${paneId}:ssh:${encodeURIComponent(sshTarget)}` : paneId;
}

/** Accept a pane id from app actions or an already-resolved runtime id. */
function activeSessionId(id: string): string {
  return activeSessionByPane.get(id) ?? id;
}

/**
 * The runtime session a layout leaf names for activity lookups. A pane this
 * window has not attached yet (a page another window holds, a tmux pane still
 * waiting for its prestart) has no entry in activeSessionByPane, so derive the
 * id its connection uses rather than looking it up under the bare pane id.
 */
export function paneActivityId(paneId: string, sshTarget?: string): string {
  return activeSessionByPane.get(paneId) ?? terminalSessionId(paneId, sshTarget);
}

/** Each leaf's runtime session id, which is what agent activity is keyed by. */
export function paneLeafIds(pane: Pane): string[] {
  return pane.kind === "leaf" ? [paneActivityId(pane.id, pane.sshTarget)] : pane.children.flatMap(paneLeafIds);
}

/** All tabs of this page, excluding nested pages. */
export function ownLeafIds(node: TreeNode): string[] {
  return node.htabs.flatMap((tab) => paneLeafIds(tab.layout));
}

/** Point a pane at a session; activity views resolve panes through this map. */
function setActiveSession(paneId: string, id: string) {
  if (activeSessionByPane.get(paneId) === id) return;
  activeSessionByPane.set(paneId, id);
  // Activity snapshots are keyed by session id. The server sends nothing when
  // a pane maps onto a session it already tracks (a reattach after reopening
  // Termany), so subscribers must re-resolve now or keep showing it inactive.
  notifyAgentActivity();
}

export type AgentActivityStatus = "working" | "done" | "error";

export type AgentActivity = {
  status: AgentActivityStatus;
  read?: boolean;
  agent?: string;
  updatedAt: number;
  taskEpoch: number;
};

const agentActivities = new Map<string, AgentActivity>();
/** Runtime session ids whose terminal input still belongs to an agent TUI. */
const agentActiveSessions = new Set<string>();
const agentActivityListeners = new Set<() => void>();
const agentSessionKinds = new Map<string, AgentActivity["agent"]>();
let agentActivitySource: EventSource | null = null;
let agentActivityInstance = "";
let agentActivityRevision = -1;
const retiredAgentActivityInstances = new Set<string>();
const agentIdleTimers = new Map<string, { timer: number; deadline: number }>();
const agentIdleReports = new Map<string, number>();
const agentResumeReports = new Map<string, number>();
const agentIdleWatchers = new Map<string, AgentIdleWatcher>();
const agentReportedInactiveEpochs = new Map<string, number>();
/** Epochs this client's own quiet window settled — the only ones it may retract. */
const agentRetractableEpochs = new Map<string, number>();
const agentTaskStartScreens = new Map<
  string,
  { taskEpoch: number; signature: string }
>();
const terminalInputSendChains = new Map<string, Promise<void>>();
const commandSendChains = new Map<string, Promise<void>>();

const AGENT_RE = /\b(OpenAI Codex|Codex CLI|Claude Code|FastClaw)\b|Use \/skills|\/model to change|bypass permissions/i;
const CODEX_RE = /\b(OpenAI Codex|Codex CLI)\b/i;
const CLAUDE_RE = /\bClaude Code\b/i;
const FASTCLAW_RE = /\bFastClaw\b/i;
const ERROR_RE =
  /\b(error|failed|failure|exception|fatal|panic|permission denied|timed out|rate limit|quota|authentication|unauthorized|forbidden|command not found)\b/i;
const BENIGN_ERROR_RE = /\b(no errors?|0 errors?|without errors?)\b/i;
const DONE_RE =
  /(?:^|\b)(done|completed|complete|finished|success|succeeded)(?:\b|$)|all checks passed|task complete|changes? applied|implementation complete/i;
const WORKING_RE = /\b(working|thinking|running|executing|editing|applying|building|testing|installing|searching|reading)\b/i;
const ALT_SCREEN_EXIT_RE = /\x1b\[\?1049l|\x1b\[\?47l|\x1b\[\?1047l/;
const AGENT_IDLE_PROMPT_RE = /(?:^|\n)\s*[›❯>]\s*$/;
const AGENT_REGISTER_TIMEOUT_MS = 2_000;

function notifyAgentActivity() {
  for (const listener of agentActivityListeners) listener();
}

function clearAgentIdleTimer(id: string) {
  const armed = agentIdleTimers.get(id);
  if (armed) window.clearTimeout(armed.timer);
  agentIdleTimers.delete(id);
}

function applyAgentActivityPayload(payload: any) {
  if (!payload?.activities || typeof payload.activities !== "object") return;
  let sameInstance = true;
  if (
    typeof payload.instance === "string" &&
    Number.isFinite(Number(payload.revision))
  ) {
    const revision = Number(payload.revision);
    if (
      payload.instance === agentActivityInstance &&
      revision < agentActivityRevision
    ) {
      return;
    }
    if (payload.instance !== agentActivityInstance) {
      if (retiredAgentActivityInstances.has(payload.instance)) return;
      if (agentActivityInstance) {
        retiredAgentActivityInstances.add(agentActivityInstance);
        if (retiredAgentActivityInstances.size > 8) {
          retiredAgentActivityInstances.delete(
            retiredAgentActivityInstances.values().next().value!,
          );
        }
      }
      sameInstance = false;
      agentActivityInstance = payload.instance;
    }
    agentActivityRevision = revision;
  }

  const next = new Map<string, AgentActivity>();
  for (const [id, value] of Object.entries(payload.activities)) {
    if (!value || typeof value !== "object") continue;
    const raw = value as Record<string, unknown>;
    if (
      raw.status !== "working" &&
      raw.status !== "done" &&
      raw.status !== "error"
    ) {
      continue;
    }
    const taskEpoch = Number(raw.taskEpoch);
    if (!Number.isSafeInteger(taskEpoch) || taskEpoch <= 0) continue;
    const agent =
      typeof raw.agent === "string" && raw.agent.trim()
        ? raw.agent.trim()
        : undefined;
    const updatedAt = Number(raw.updatedAt);
    next.set(id, {
      status: raw.status,
      read: raw.status === "done" && completionRead(
        sameInstance ? agentActivities.get(id) : undefined,
        taskEpoch,
        raw.read === true,
      ),
      agent,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
      taskEpoch,
    });
    if (agent) agentSessionKinds.set(id, agent);
  }
  const nextActiveSessions = new Set<string>(
    Array.isArray(payload.activeSessions)
      ? payload.activeSessions.filter(
          (id: unknown): id is string => typeof id === "string" && !!id,
        )
      : [],
  );

  const unchanged = next.size === agentActivities.size &&
    nextActiveSessions.size === agentActiveSessions.size &&
    [...nextActiveSessions].every((id) => agentActiveSessions.has(id)) &&
    [...next].every(([id, activity]) => {
      const previous = agentActivities.get(id);
      return previous && activityKey(previous) === activityKey(activity);
    });
  if (unchanged) {
    for (const id of next.keys()) completeAgentActivityIfIdle(id);
    return;
  }

  for (const [id, previous] of agentActivities) {
    const current = next.get(id);
    if (
      !current ||
      current.status !== "working" ||
      current.taskEpoch !== previous.taskEpoch
    ) {
      clearAgentIdleTimer(id);
    }
  }
  agentActivities.clear();
  for (const [id, activity] of next) agentActivities.set(id, activity);
  agentActiveSessions.clear();
  for (const id of nextActiveSessions) agentActiveSessions.add(id);
  notifyAgentActivity();
  for (const id of next.keys()) completeAgentActivityIfIdle(id);
}

function ensureAgentActivitySync() {
  if (isDemo || agentActivitySource) return;
  void fetch(`${apiUrl()}/api/activity`)
    .then(async (response) => {
      if (response.ok) applyAgentActivityPayload(await readJsonResponse(response));
    })
    .catch(() => {});
  if (typeof EventSource === "undefined") return;
  const source = new EventSource(`${apiUrl()}/api/activity/events`);
  source.addEventListener("activity", (event) => {
    try {
      applyAgentActivityPayload(
        JSON.parse((event as MessageEvent<string>).data),
      );
    } catch {
      /* the next event is another complete snapshot */
    }
  });
  source.onerror = () => {};
  agentActivitySource = source;
}

async function registerRemoteAgentActivity(
  id: string,
  agent: string,
  restoring = false,
): Promise<boolean> {
  if (isDemo) return true;
  const controller = new AbortController();
  const timeout = window.setTimeout(
    () => controller.abort(),
    AGENT_REGISTER_TIMEOUT_MS,
  );
  try {
    const response = await fetch(`${apiUrl()}/api/activity/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, agent, restoring }),
      signal: controller.signal,
    });
    if (!response.ok) return false;
    applyAgentActivityPayload(await readJsonResponse(response));
    return true;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeout);
  }
}

function stripTerminalControls(data: string): string {
  return data
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function detectAgent(text: string): AgentActivity["agent"] | undefined {
  if (CLAUDE_RE.test(text)) return "claude";
  if (CODEX_RE.test(text)) return "codex";
  if (FASTCLAW_RE.test(text)) return "fastclaw";
  return undefined;
}

function setAgentActivity(
  id: string,
  status: AgentActivityStatus,
  agent?: AgentActivity["agent"],
  taskEpoch?: number,
) {
  const prev = agentActivities.get(id);
  if (agent) agentSessionKinds.set(id, agent);
  const next: AgentActivity = {
    status,
    agent: agent ?? prev?.agent,
    updatedAt: Date.now(),
    taskEpoch:
      taskEpoch ??
      (status === "working" && prev?.status !== "working"
        ? (prev?.taskEpoch ?? 0) + 1
        : prev?.taskEpoch ?? 1),
  };
  if (
    prev &&
    prev.status === next.status &&
    prev.agent === next.agent &&
    prev.taskEpoch === next.taskEpoch &&
    Date.now() - prev.updatedAt < 1000
  ) {
    return;
  }
  if (status === "done") next.read = completionRead(prev, next.taskEpoch);
  agentActivities.set(id, next);
  notifyAgentActivity();
}

function startLocalAgentActivity(
  id: string,
  agent?: AgentActivity["agent"],
) {
  const nextEpoch = (agentActivities.get(id)?.taskEpoch ?? 0) + 1;
  const session = sessions.get(id);
  clearAgentIdleTimer(id);
  agentIdleReports.delete(id);
  agentResumeReports.delete(id);
  agentIdleWatcher(id).reset(
    session?.term.buffer.active.type === "alternate",
  );
  agentReportedInactiveEpochs.delete(id);
  agentRetractableEpochs.delete(id);
  agentTaskStartScreens.set(id, {
    taskEpoch: nextEpoch,
    signature: sessionScreenSignature(id),
  });
  agentActiveSessions.add(id);
  setAgentActivity(id, "working", agent, nextEpoch);
}

type RenderedAgentTransition = AgentScreenTransition;

function agentIdleWatcher(id: string): AgentIdleWatcher {
  let watcher = agentIdleWatchers.get(id);
  if (!watcher) {
    watcher = new AgentIdleWatcher();
    agentIdleWatchers.set(id, watcher);
  }
  return watcher;
}

/**
 * Feed the freshly rendered screen to this session's watcher. Judging live is
 * what lets a repaint restart the quiet window instead of banking silence the
 * agent never actually took.
 */
function observeScreenForActivity(id: string): RenderedAgentTransition | null {
  const session = sessions.get(id);
  if (!session) return null;
  const watcher = agentIdleWatcher(id);
  watcher.update(readAgentScreen(session.term), Date.now(), agentActivities.get(id)?.taskEpoch);
  return watcher.pending;
}

function completeAgentActivityIfIdle(id: string) {
  const activity = agentActivities.get(id);
  const session = sessions.get(id);
  if (!activity || !session || session.restoring) {
    clearAgentIdleTimer(id);
    return;
  }
  const transition = observeScreenForActivity(id);
  // A settled status contradicted by fresh busy evidence was settled too
  // early: the agent stalled past the quiet window and is still working the
  // exact same task. Only a completion this quiet window itself produced, on
  // a screen the agent still owned, may be taken back that way — a done the
  // pty proved (an agent that exited, an OSC report) is not the screen's to
  // overturn, and a question waiting on a person is never demoted to work in
  // progress. The detector reads the live screen even when the user scrolls
  // into history, so historical spinner rows cannot influence the decision.
  if (
    activity.status === "done" &&
    agentRetractableEpochs.get(id) === activity.taskEpoch &&
    agentReportedInactiveEpochs.get(id) !== activity.taskEpoch &&
    transition === null &&
    agentIdleWatcher(id).busyVisible
  ) {
    clearAgentIdleTimer(id);
    resumeAgentActivity(id, activity);
    return;
  }
  // Red remains latched while the agent owns input, but a returned shell
  // clears it just like green, including the first screen after reconnect.
  if (
    activity.status === "error" &&
    (transition?.status !== "done" || transition.agentActive)
  ) {
    clearAgentIdleTimer(id);
    return;
  }
  const start = agentTaskStartScreens.get(id);
  // A task the agent has not answered on screen yet concludes nothing: the
  // composer it was submitted from still looks exactly like an idle one.
  if (
    activity.status === "working" &&
    start?.taskEpoch === activity.taskEpoch &&
    start.signature === sessionScreenSignature(id)
  ) {
    clearAgentIdleTimer(id);
    return;
  }
  // A task that already reads as finished may still stop to ask something —
  // agents idle at their composer between steps, so the question lands after
  // the green. Waiting on a person is not the same as being done, so a
  // confirmation is allowed to repaint a finished task; nothing else is.
  if (
    activity.status === "done" &&
    transition?.status !== "error" &&
    (transition?.status !== "done" ||
      transition.agentActive ||
      agentReportedInactiveEpochs.get(id) === activity.taskEpoch)
  ) {
    clearAgentIdleTimer(id);
    return;
  }
  if (!transition) {
    clearAgentIdleTimer(id);
    return;
  }
  if (agentIdleReports.get(id) === activity.taskEpoch) return;
  // The watcher pushes its deadline out on every repaint, so re-arming only
  // when the deadline actually moves keeps one timeout per quiet window.
  const deadline = agentIdleWatcher(id).deadline;
  if (deadline === null) {
    clearAgentIdleTimer(id);
    return;
  }
  const armed = agentIdleTimers.get(id);
  if (armed?.deadline === deadline) return;
  clearAgentIdleTimer(id);

  const observedEpoch = activity.taskEpoch;
  const observedStatus = transition.status;
  agentIdleTimers.set(id, {
    deadline,
    timer: window.setTimeout(async () => {
      agentIdleTimers.delete(id);
      const latest = agentActivities.get(id);
      const watcher = agentIdleWatcher(id);
      const confirmed = watcher.pending;
      if (
        !latest ||
        (latest.status === "error" &&
          (confirmed?.status !== "done" || confirmed.agentActive)) ||
        latest.taskEpoch !== observedEpoch ||
        !confirmed ||
        confirmed.status !== observedStatus ||
        watcher.deadline !== deadline ||
        (latest.status === "done" &&
          confirmed.status !== "error" &&
          (confirmed.status !== "done" || confirmed.agentActive))
      ) {
        return;
      }
      // Settled by this quiet window, on a screen the agent still owned: the
      // one shape of completion live busy evidence is allowed to take back.
      if (confirmed.status === "done" && confirmed.agentActive) {
        agentRetractableEpochs.set(id, observedEpoch);
      }
      if (isDemo) {
        const presenceChanged = confirmed.agentActive
          ? !agentActiveSessions.has(id)
          : agentActiveSessions.delete(id);
        if (confirmed.agentActive) agentActiveSessions.add(id);
        if (latest.status === "working" || confirmed.status === "error") {
          setAgentActivity(
            id,
            confirmed.status,
            latest.agent,
            observedEpoch,
          );
        } else if (presenceChanged) {
          notifyAgentActivity();
        }
        return;
      }
      agentIdleReports.set(id, observedEpoch);
      try {
        const response = await fetch(`${apiUrl()}/api/activity/report`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id,
            taskEpoch: observedEpoch,
            status: confirmed.status,
            agentActive: confirmed.agentActive,
            sawBusy: watcher.sawBusy(observedEpoch),
          }),
        });
        if (response.ok) {
          if (confirmed.status === "done" && !confirmed.agentActive) {
            agentReportedInactiveEpochs.set(id, observedEpoch);
          }
          applyAgentActivityPayload(await readJsonResponse(response));
        }
      } catch {
        // A later terminal write or SSE event will try the observation again.
      } finally {
        if (agentIdleReports.get(id) === observedEpoch) {
          agentIdleReports.delete(id);
        }
      }
    }, Math.max(0, deadline - Date.now())),
  });
}

/**
 * Pull a prematurely settled task back to working: the screen is repainting
 * busy evidence for the same epoch, so it never actually finished. This is
 * the user's manual recovery — pressing Enter to force yellow — made
 * automatic and side-effect free: same epoch rather than a new task, and no
 * bytes written to the pty, so the agent is never fed a stray newline.
 * Local first, so the dot recovers ahead of the server round-trip.
 */
function resumeAgentActivity(id: string, activity: AgentActivity) {
  if (agentResumeReports.get(id) === activity.taskEpoch) return;
  agentResumeReports.set(id, activity.taskEpoch);
  // One retraction per completion this quiet window settled: spending the mark
  // here keeps a later authoritative done for the same epoch — an OSC report,
  // an agent that exited — out of reach of a stale busy row, and keeps a
  // refusal from re-firing on every rendered frame. Put back below when the
  // report never reached the server.
  agentRetractableEpochs.delete(id);
  setAgentActivity(id, "working", activity.agent, activity.taskEpoch);
  if (isDemo) {
    agentResumeReports.delete(id);
    return;
  }
  void (async () => {
    let accepted = false;
    let answered = false;
    try {
      const response = await fetch(`${apiUrl()}/api/activity/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id,
          taskEpoch: activity.taskEpoch,
          status: "working",
          agentActive: true,
        }),
      });
      if (response.ok) {
        const payload = await readJsonResponse(response);
        // The server refuses a session whose pty the shell already took back,
        // and says so: a refusal is an answer, not a lost report.
        answered = true;
        accepted = payload?.accepted !== false;
        applyAgentActivityPayload(payload);
      }
    } catch {
      // Put back below, so the next rendered write retries the retraction.
    } finally {
      const latest = agentActivities.get(id);
      const sameTask = latest?.taskEpoch === activity.taskEpoch;
      // A refused or unsent retraction has to give the optimistic yellow back,
      // or the entry condition above stays false and the retry never comes.
      if (!accepted && sameTask && latest?.status === "working") {
        agentActivities.set(id, activity);
        notifyAgentActivity();
      }
      // Only a report that never got an answer is worth asking again; a
      // refusal stands, or the dot strobes against a server that keeps saying
      // no on every frame.
      if (!answered && sameTask) {
        agentRetractableEpochs.set(id, activity.taskEpoch);
      }
      if (agentResumeReports.get(id) === activity.taskEpoch) {
        agentResumeReports.delete(id);
      }
    }
  })();
}

function updateAgentActivityFromOutput(id: string, data: string) {
  if (!isDemo) return;
  const text = stripTerminalControls(data);
  if (!text.trim()) return;
  const prev = agentActivities.get(id);
  const agent = detectAgent(text);
  const isAgentOutput = !!prev || !!agent || AGENT_RE.test(text);
  if (!isAgentOutput) return;
  if ((agent || AGENT_RE.test(text)) && !agentActiveSessions.has(id)) {
    agentActiveSessions.add(id);
    notifyAgentActivity();
  }

  if (ERROR_RE.test(text) && !BENIGN_ERROR_RE.test(text)) {
    setAgentActivity(id, "error", agent);
    return;
  }
  if (DONE_RE.test(text)) {
    setAgentActivity(id, "done", agent);
    return;
  }
  if (prev?.status === "working" && (ALT_SCREEN_EXIT_RE.test(data) || shellPromptVisible(text) || AGENT_IDLE_PROMPT_RE.test(text))) {
    setAgentActivity(id, "done", agent);
    return;
  }
  if (!prev || prev.status === "working" || WORKING_RE.test(text)) {
    setAgentActivity(id, "working", agent);
  }
}

function noteAgentInput(id: string, data: string, isSubmit = true) {
  if (!isDemo) return;
  // A synthetic newline is never a submit — in demo mode no less, where the
  // scripted reply still drives the activity animation from its own output.
  if (!isSubmit || !data.includes("\r")) return;
  const session = sessions.get(id);
  if (!session) return;
  if (agentActivities.has(id) || AGENT_RE.test(sessionVisibleText(id))) {
    startLocalAgentActivity(id);
  }
}

function submittedAgentForTerminalInput(
  id: string,
  data: string,
): string | undefined {
  if (isDemo || !data.includes("\r")) return undefined;
  const visible = sessionVisibleText(id);
  if (
    !agentInputPromptVisible(visible) &&
    !agentConfirmationPromptVisible(visible, sessionCursorLine(id))
  ) {
    return undefined;
  }
  return (
    agentActivities.get(id)?.agent ??
    agentSessionKinds.get(id) ??
    detectAgent(visible)
  );
}

function writeTerminalInput(id: string, session: Session, data: string, isSubmit = true) {
  // A synthetic newline (Shift+Enter) carries a CR in its bytes but is not a
  // submit: running submit detection on it would flash the agent "working"
  // state and hold the bytes behind the activity registration roundtrip.
  const agent = isSubmit ? submittedAgentForTerminalInput(id, data) : undefined;
  const previous = terminalInputSendChains.get(id);
  if (!agent && !previous) {
    session.backend.write(data);
    return;
  }

  // Yellow appears immediately, while the server registration remains ordered
  // before Enter so a fast completion cannot be overwritten by a late start.
  if (agent) startLocalAgentActivity(id, agent);
  const run = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (agent) {
        await registerRemoteAgentActivity(id, agent);
        const registered = agentActivities.get(id);
        if (registered?.status === "working") {
          clearAgentIdleTimer(id);
          agentTaskStartScreens.set(id, {
            taskEpoch: registered.taskEpoch,
            signature: sessionScreenSignature(id),
          });
        }
      }
      if (sessions.get(id) === session) session.backend.write(data);
    });
  terminalInputSendChains.set(id, run);
  const cleanup = () => {
    if (terminalInputSendChains.get(id) === run) {
      terminalInputSendChains.delete(id);
    }
  };
  void run.then(cleanup, cleanup);
}

/**
 * Everything xterm emits — plus the synthetic Shift+Enter newline, which
 * bypasses xterm's encoder — funnels through here: an Enter-containing
 * keystroke wakes an ended SSH session, every keystroke feeds the agent
 * activity trackers, and the bytes go to the backend in submit order.
 *
 * `isSubmit` carries the keystroke's intent, which the bytes alone cannot:
 * the synthetic newline shares its CR with a real submit. Only a submit runs
 * submit detection; a newline skips it and goes straight to the backend
 * (still ordered behind any in-flight submit chain).
 */
function deliverTerminalInput(
  id: string,
  session: Session,
  term: Terminal,
  sshTarget: string | undefined,
  data: string,
  isSubmit = true
) {
  if ((sshTarget || session.tmuxSession) && session.ended) {
    if (/[\r\n]/.test(data)) {
      term.write("\r\n");
      session.reconnectAttempts = 0;
      session.restart?.();
    }
    return;
  }
  session.pasteUndo.input(data);
  noteAgentInput(id, data, isSubmit);
  writeTerminalInput(id, session, data, isSubmit);
}

export function subscribeAgentActivity(listener: () => void): () => void {
  agentActivityListeners.add(listener);
  ensureAgentActivitySync();
  return () => agentActivityListeners.delete(listener);
}

function activityKey(activity: AgentActivity): string {
  return `${activity.status}:${activity.agent ?? ""}:${activity.updatedAt}:${activity.taskEpoch}:${!!activity.read}`;
}

export function agentActivitySnapshot(ids: string[]): string {
  return ids.map((id) => {
    id = activeSessionId(id);
    const activity = agentActivities.get(id);
    const active = agentActiveSessions.has(id) ? "active" : "inactive";
    return `${id}:${active}:${activity ? activityKey(activity) : ""}`;
  }).join("|");
}

/** Whether any of these panes is still inside an agent TUI conversation. */
export function hasActiveAgentSession(ids: string[]): boolean {
  return ids.some((id) => agentActiveSessions.has(activeSessionId(id)));
}

/** The agent whose TUI owns this pane's terminal right now, if any. */
export function activeAgentKind(id: string): string | undefined {
  id = activeSessionId(id);
  if (!agentActiveSessions.has(id)) return undefined;
  return agentActivities.get(id)?.agent ?? agentSessionKinds.get(id);
}

export function paneAgentActivity(id: string): AgentActivity | undefined {
  return agentActivities.get(activeSessionId(id));
}

export const ACTIVITY_INDICATORS = ["working", "done", "read", "error"] as const;
export type ActivityIndicator = (typeof ACTIVITY_INDICATORS)[number];
export type AgentActivitySummary = Record<ActivityIndicator, number>;

export function activityIndicator(activity: Pick<AgentActivity, "status" | "read">): ActivityIndicator {
  return activity.status === "done" && activity.read ? "read" : activity.status;
}

export function agentActivitySummary(ids: string[]): AgentActivitySummary {
  const summary: AgentActivitySummary = { working: 0, done: 0, read: 0, error: 0 };
  for (const id of new Set(ids)) {
    const activity = paneAgentActivity(id);
    if (activity) summary[activityIndicator(activity)]++;
  }
  return summary;
}

export function acknowledgeAgentActivities(ids: string[]) {
  const items = [...new Set(ids.map(activeSessionId))].flatMap((id) => {
    const activity = agentActivities.get(id);
    return activity?.status === "done" && !activity.read
      ? [{ id, taskEpoch: activity.taskEpoch }]
      : [];
  });
  if (!items.length) return;
  if (isDemo) {
    for (const { id, taskEpoch } of items) {
      const activity = agentActivities.get(id);
      if (activity?.taskEpoch !== taskEpoch) continue;
      if (agentActiveSessions.has(id)) activity.read = true;
      else agentActivities.delete(id);
    }
    notifyAgentActivity();
    return;
  }
  fetch(`${apiUrl()}/api/activity/ack`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  })
    .then(async (response) => {
      if (response.ok) {
        applyAgentActivityPayload(await readJsonResponse(response));
      }
    })
    .catch(() => {});
}

export function agentActivityTitle(
  activity: { status: ActivityIndicator; agent?: string },
): string {
  const language = getLanguage();
  const agent = activity.agent
    ? loadAgentConfigs().find((config) => config.id === activity.agent)?.name ??
      activity.agent
    : translate(language, "activity.genericAgent");
  return translate(language, `activity.${activity.status}`, { agent });
}

/**
 * Lines of scrollback retained in memory and in rendered history snapshots.
 * The server's capped raw-output ring remains a fallback for older saves.
 */
const SCROLLBACK_LINES = 5000;

function readScrollState(term: Terminal): TerminalScrollState {
  const buf = term.buffer.active;
  return {
    hasOverflow: buf.baseY > 0,
    atTop: buf.viewportY <= 0,
    atBottom: buf.viewportY >= buf.baseY,
  };
}

function notifyScrollState(id: string) {
  const session = sessions.get(id);
  const listeners = scrollListeners.get(id);
  if (!session || !listeners?.size) return;
  const state = readScrollState(session.term);
  for (const listener of listeners) listener(state);
}

function settleSessionAtBottom(id: string, focus = false) {
  const session = sessions.get(id);
  if (!session) return;
  const buffer = session.term.buffer.active;
  if (buffer.viewportY !== buffer.baseY) session.term.scrollToBottom();
  if (focus) session.term.focus();
  // Some terminal UIs redraw prompts via cursor moves/repaints instead of new
  // lines. Let xterm commit the write/render first, then pin the viewport again
  // so "bottom" means the live input area, not the previous scrollback edge.
  if (session.bottomFramePending) return;
  session.bottomFramePending = true;
  requestAnimationFrame(() => {
    session.bottomFramePending = false;
    const latest = sessions.get(id);
    if (latest !== session || !latest.followOutput || Date.now() < latest.manualScrollUntil) return;
    const buffer = latest.term.buffer.active;
    if (buffer.viewportY !== buffer.baseY) latest.term.scrollToBottom();
    notifyScrollState(id);
  });
}

export function subscribeTerminalScrollState(
  id: string,
  listener: (state: TerminalScrollState) => void
): () => void {
  let listeners = scrollListeners.get(id);
  if (!listeners) {
    listeners = new Set();
    scrollListeners.set(id, listeners);
  }
  // Notified after every PTY write and scroll step; forward only real changes
  // so the pane's scroll buttons do not re-render per output chunk.
  let last: TerminalScrollState | null = null;
  const deduped = (state: TerminalScrollState) => {
    if (
      last &&
      last.hasOverflow === state.hasOverflow &&
      last.atTop === state.atTop &&
      last.atBottom === state.atBottom
    ) return;
    last = state;
    listener(state);
  };
  listeners.add(deduped);
  const session = sessions.get(id);
  if (session) deduped(readScrollState(session.term));
  return () => {
    listeners?.delete(deduped);
    if (listeners?.size === 0) scrollListeners.delete(id);
  };
}

/**
 * The terminal palette in effect. New sessions are created with it, and
 * applyTermTheme() retints every live session when the user switches themes.
 * Kept here (not in React) because the sessions it paints also live here.
 */
let currentTermTheme: ITheme = {
  background: "#0e1116",
  foreground: "#d7dce2",
  cursor: "#5ccfe6",
  selectionBackground: "#2a3441",
};

const HIDDEN_CURSOR = "rgba(0, 0, 0, 0)";

function inactiveTermTheme(): ITheme {
  return {
    ...currentTermTheme,
    cursor: HIDDEN_CURSOR,
    cursorAccent: HIDDEN_CURSOR,
  };
}

/**
 * Project canonical pane focus into xterm's renderer rather than asking the
 * renderer to infer it from WebKit's focus events. A transparent bar avoids
 * WebGL's block-cursor cell colour override, so it is invisible even if
 * xterm's private browser-focus flag is stale.
 */
function setSessionCursorFocused(
  session: Session,
  focused: boolean,
  forceTheme = false,
): boolean {
  let changed = false;
  if (focused) {
    if (forceTheme || session.term.options.theme !== currentTermTheme) {
      session.term.options.theme = currentTermTheme;
      changed = true;
    }
    if (session.term.options.cursorStyle !== "block") {
      session.term.options.cursorStyle = "block";
      changed = true;
    }
    if (!session.term.options.cursorBlink) {
      session.term.options.cursorBlink = true;
      changed = true;
    }
    return changed;
  }
  const theme = session.term.options.theme;
  if (forceTheme || theme?.cursor !== HIDDEN_CURSOR || theme?.cursorAccent !== HIDDEN_CURSOR) {
    session.term.options.theme = inactiveTermTheme();
    changed = true;
  }
  if (session.term.options.cursorStyle !== "bar") {
    session.term.options.cursorStyle = "bar";
    changed = true;
  }
  if (session.term.options.cursorBlink) {
    session.term.options.cursorBlink = false;
    changed = true;
  }
  return changed;
}

/** User-configured font, loaded once at startup and updated from Settings.
 *  Every new session starts with these; applyFontFamily / applyFontSize
 *  push changes to all live sessions immediately. */
let currentFontFamily: string = loadFontConfig().family;
let currentFontSize: number = loadFontConfig().size;

const MIN_FONT_SIZE = 9;
const MAX_FONT_SIZE = 32;

function applyTerminalFontSize(id: string, next: number) {
  id = activeSessionId(id);
  const session = sessions.get(id);
  if (!session) return;
  const size = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, next));
  if (session.term.options.fontSize === size) return;
  session.term.options.fontSize = size;
  requestAnimationFrame(() => fitSession(id));
}

export function adjustTerminalFontSize(id: string, delta: number) {
  id = activeSessionId(id);
  const current = sessions.get(id)?.term.options.fontSize ?? currentFontSize;
  applyTerminalFontSize(id, current + delta);
}

export function resetTerminalFontSize(id: string) {
  applyTerminalFontSize(id, currentFontSize);
}

const IMAGE_MIMES = new Set(["image/gif", "image/jpeg", "image/png", "image/tiff", "image/webp"]);
const IMAGE_UTIS = new Map([
  ["public.jpeg", "image/jpeg"],
  ["public.jpg", "image/jpeg"],
  ["public.png", "image/png"],
  ["public.tiff", "image/tiff"],
  ["org.webmproject.webp", "image/webp"],
]);

function normalizeImageType(value: string): string {
  const type = value.toLowerCase();
  return IMAGE_UTIS.get(type) ?? type;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function readJsonResponse(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function uploadClipboardImage(file: File): Promise<string> {
  const type = normalizeImageType(file.type) || "image/png";
  const res = await fetch(`${apiUrl()}/api/paste-image?type=${encodeURIComponent(type)}`, {
    method: "POST",
    body: file,
  });
  let payload = await readJsonResponse(res);
  if (res.status === 404) {
    const fallback = await fetch(`${apiUrl()}/api/paste-image`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, data: arrayBufferToBase64(await file.arrayBuffer()) }),
    });
    payload = await readJsonResponse(fallback);
    if (!fallback.ok) throw new Error(payload.error ?? `upload failed (${fallback.status})`);
    return String(payload.path);
  }
  if (!res.ok) throw new Error(payload.error ?? `upload failed (${res.status})`);
  return String(payload.path);
}

/** Upload to the SSH pane's remote host; resolves to the path there. */
async function uploadClipboardImageToRemote(sessionId: string, file: File): Promise<string> {
  const type = normalizeImageType(file.type) || "image/png";
  const params = new URLSearchParams({ session: sessionId, type });
  const res = await fetch(`${apiUrl()}/api/ssh-paste-image?${params}`, {
    method: "POST",
    body: file,
  });
  const payload = await readJsonResponse(res);
  if (!res.ok || !payload.path) throw new Error(payload.error ?? `remote upload failed (${res.status})`);
  return String(payload.path);
}

function pastedImages(e: ClipboardEvent): File[] {
  const items = Array.from(e.clipboardData?.items ?? []);
  return items
    .filter((item) => IMAGE_MIMES.has(normalizeImageType(item.type)))
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
}

/**
 * IME event tracing, enabled with `?imedebug` in the URL. Logs every
 * keyboard/composition/input event on xterm's hidden textarea plus what xterm
 * actually emits to the PTY, into an on-screen overlay + console. Kept as a
 * diagnostic — WebKit's IME event ordering has bitten us before (see
 * fixWebkitImeDirectInsert) and this pinpoints such bugs in one screenshot.
 */
const IME_DEBUG = new URLSearchParams(location.search).has("imedebug");
let imeLogEl: HTMLDivElement | null = null;
function imeLog(line: string) {
  if (!IME_DEBUG) return;
  if (!imeLogEl) {
    imeLogEl = document.createElement("div");
    imeLogEl.style.cssText =
      "position:fixed;right:8px;bottom:8px;z-index:9999;max-width:60vw;max-height:45vh;" +
      "overflow:auto;background:rgba(0,0,0,.88);color:#9f9;font:11px/1.5 Menlo,monospace;" +
      "padding:8px 10px;border-radius:6px;pointer-events:none;white-space:pre-wrap;";
    document.body.appendChild(imeLogEl);
  }
  imeLogEl.textContent += line + "\n";
  imeLogEl.scrollTop = imeLogEl.scrollHeight;
  console.log("[ime]", line);
}

function traceImeEvents(term: Terminal) {
  if (!IME_DEBUG || !term.textarea) return;
  const ta = term.textarea;
  const fmt = (v: unknown) => JSON.stringify(v ?? null);
  for (const type of ["keydown", "keypress", "keyup"]) {
    ta.addEventListener(
      type,
      (e) => {
        const k = e as KeyboardEvent;
        imeLog(
          `${type} key=${fmt(k.key)} code=${k.code} keyCode=${k.keyCode} ` +
            `composing=${k.isComposing} ta=${fmt(ta.value)}`
        );
      },
      true
    );
  }
  for (const type of ["compositionstart", "compositionupdate", "compositionend"]) {
    ta.addEventListener(
      type,
      (e) => imeLog(`${type} data=${fmt((e as CompositionEvent).data)} ta=${fmt(ta.value)}`),
      true
    );
  }
  for (const type of ["beforeinput", "input"]) {
    ta.addEventListener(
      type,
      (e) => {
        const i = e as InputEvent;
        imeLog(
          `${type} inputType=${i.inputType} data=${fmt(i.data)} ` +
            `composing=${i.isComposing} ta=${fmt(ta.value)}`
        );
      },
      true
    );
  }
  ta.addEventListener("focus", () => imeLog("focus"), true);
  ta.addEventListener("blur", () => imeLog("blur"), true);
}

/** Switch the terminal palette: future sessions + all currently open ones. */
export function applyTermTheme(theme: ITheme) {
  currentTermTheme = theme;
  for (const s of sessions.values()) {
    const focused = s.el.closest(".pane-slot")?.classList.contains("focused") ?? false;
    setSessionCursorFocused(s, focused, true);
  }
}

// The bundled "Symbols Nerd Font Mono" (@font-face in styles.css) loads
// asynchronously, and the WebGL renderer caches every glyph it draws into a
// texture atlas — icons painted before the font arrives would stay tofu boxes
// forever. Once the font is actually usable, re-rasterize every open terminal;
// sessions created after that pick the font up on their own.
let symbolsFontWatch: Promise<void> | null = null;
function refreshOnSymbolsFontLoad() {
  if (symbolsFontWatch || typeof document === "undefined" || !document.fonts?.load) return;
  symbolsFontWatch = document.fonts
    .load(`${currentFontSize}px "${SYMBOLS_FONT_FAMILY}"`)
    .then((faces) => {
      if (faces.length === 0) return;
      for (const s of sessions.values()) {
        s.term.clearTextureAtlas();
        s.term.refresh(0, s.term.rows - 1);
      }
    })
    .catch(() => {
      symbolsFontWatch = null;
    });
}

/** Push a font family change to every live terminal + future sessions. The
 *  symbols fallback rides along so Nerd Font icons survive any font choice. */
export function applyFontFamily(family: string) {
  currentFontFamily = family;
  for (const s of sessions.values()) s.term.options.fontFamily = withSymbolsFallback(family);
}

/** Push a font size change to every live terminal + future sessions. */
export function applyFontSize(size: number) {
  currentFontSize = size;
  for (const s of sessions.values()) s.term.options.fontSize = size;
}

/**
 * Release a terminal mouse drag whose mouseup never arrived.
 *
 * xterm's SelectionService (and its mouse-tracking drag reporting) attach
 * document-level mousemove/mouseup on mousedown and only stop on mouseup —
 * mousemove never checks `buttons`. WKWebView on macOS drops that mouseup
 * when the button is released outside the window, over a native menu or
 * dialog, or mid window-drag, leaving xterm stuck in drag mode: every later
 * hover extends a huge selection with no button held. The first mousemove
 * that reports the primary button up finishes the drag with a synthetic
 * mouseup before xterm sees the move.
 */
let stuckDragGuardInstalled = false;
function installStuckDragGuard() {
  if (stuckDragGuardInstalled) return;
  stuckDragGuardInstalled = true;
  let primaryDragInTerminal = false;
  window.addEventListener(
    "mousedown",
    (event) => {
      primaryDragInTerminal =
        event.button === 0 &&
        event.target instanceof Element &&
        event.target.closest(".term-host") !== null;
    },
    true,
  );
  window.addEventListener("mouseup", () => { primaryDragInTerminal = false; }, true);
  window.addEventListener(
    "mousemove",
    (event) => {
      if (!primaryDragInTerminal || event.buttons & 1) return;
      primaryDragInTerminal = false;
      // Dispatched on the move's target so it bubbles through the term host
      // (select-to-copy) up to the document, where xterm removes its drag
      // listeners before this mousemove reaches them.
      (event.target ?? document).dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          buttons: event.buttons,
          clientX: event.clientX,
          clientY: event.clientY,
          screenX: event.screenX,
          screenY: event.screenY,
        }),
      );
    },
    true,
  );
}

/** A tmux attach that lasted this long counts as having reconnected. */
const TMUX_RECONNECT_HEALTHY_MS = 30_000;

/** Reattach an ended tmux session after a backoff; network recovery skips the wait. */
function scheduleTmuxReconnect(session: Session, delay: number) {
  if (session.reconnectTimer !== null) window.clearTimeout(session.reconnectTimer);
  session.reconnectAttempts++;
  session.reconnectTimer = window.setTimeout(() => {
    session.reconnectTimer = null;
    session.restart?.();
  }, delay);
  installOnlineReconnect();
}

let onlineReconnectInstalled = false;
function installOnlineReconnect() {
  if (onlineReconnectInstalled) return;
  onlineReconnectInstalled = true;
  window.addEventListener("online", () => {
    for (const session of sessions.values()) {
      if (session.reconnectTimer === null) continue;
      session.restart?.();
    }
  });
}

/**
 * Connect a tmux pane that is not on screen yet, so its session is attached
 * (and its agent tracked) before the user visits it. The terminal opens into
 * the DOM later, on the normal attachSession() path. `size` seeds the PTY so
 * attaching does not shrink the tmux window to 80x24 for other clients.
 */
export function prestartSession(
  paneId: string,
  options: { sshTarget: string; tmuxSession: string; cwdFrom?: string[]; size?: { cols: number; rows: number } },
) {
  const id = terminalSessionId(paneId, options.sshTarget);
  if (sessions.has(id) || activeSessionByPane.has(paneId)) return;
  setActiveSession(paneId, id);
  let owned = sessionIdsByPane.get(paneId);
  if (!owned) {
    owned = new Set();
    sessionIdsByPane.set(paneId, owned);
  }
  owned.add(id);
  const s = getSession(id, options.cwdFrom, options.sshTarget, paneId, options.tmuxSession);
  if (options.size && !s.opened) {
    const cols = Math.max(20, options.size.cols);
    const rows = Math.max(5, options.size.rows);
    s.term.resize(cols, rows);
    s.backend.resize(cols, rows);
    s.presized = true;
  }
}

// xterm updates these metrics on resize, zoom and font changes. Reading
// them during a wheel gesture avoids forcing DOM layout for every tick.
function rendererCellSize(term: Terminal) {
  return (term as unknown as {
    _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } };
  })._core?._renderService?.dimensions?.css?.cell;
}

/** One character cell of an on-screen terminal, in CSS pixels. */
export function measuredCellSize(): { width: number; height: number } | undefined {
  for (const s of sessions.values()) {
    if (!s.opened || !s.el.isConnected) continue;
    const cell = rendererCellSize(s.term);
    if (cell && cell.width > 0 && cell.height > 0) return { width: cell.width, height: cell.height };
  }
  return undefined;
}

function getSession(id: string, cwdFrom?: string[], sshTarget?: string, paneId = id, tmuxSession?: string): Session {
  installStuckDragGuard();
  const existing = sessions.get(id);
  if (existing) return existing;

  const el = document.createElement("div");
  el.className = "term-host";

  const term = new Terminal({
    fontFamily: withSymbolsFallback(currentFontFamily),
    fontSize: currentFontSize,
    scrollback: SCROLLBACK_LINES,
    // Sessions start visually inactive. The canonical focus reconciler turns
    // exactly one into a blinking block after it has been attached.
    cursorBlink: false,
    cursorStyle: "bar",
    // xterm's default inactive cursor is a full-strength outline in the same
    // accent colour. That makes a correctly blurred pane still look focused,
    // especially immediately after splitting. The pane ring/header retain the
    // remembered focus cue; only the terminal that owns keyboard input draws
    // a cursor.
    cursorInactiveStyle: "none",
    allowProposedApi: true,
    // Lets art-forward themes use an rgba() terminal background so the window
    // artwork shows through the pane veil; opaque themes render identically.
    allowTransparency: true,
    theme: inactiveTermTheme(),
  });

  const fit = new FitAddon();
  term.loadAddon(fit);

  const search = new SearchAddon();
  term.loadAddon(search);

  // xterm swallows every keydown it decides to handle (preventDefault +
  // stopPropagation) before it can bubble up to App.tsx's window-level
  // shortcut listener — so with a terminal focused (the common case, since
  // typing IS the terminal), app shortcuts like ⌘W silently did nothing.
  // Step aside for any key that matches a live user shortcut binding so it
  // reaches the app instead of being typed into the shell.
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const keybindings = loadKeybindings();
    for (const action of ACTIONS) {
      if (matchChord(event, keybindings[action.id] ?? action.default)) return false;
    }
    if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyZ") {
      event.preventDefault();
      event.stopPropagation();
      undoTerminalSession(id);
      return false;
    }
    // Shift+Enter inserts a newline instead of submitting. xterm encodes it
    // as a bare CR — byte-identical to Enter — so intercept it here, where
    // returning false skips xterm's encoding entirely, and send the same
    // ESC CR bytes Option+Enter already produces (see shiftEnter.ts).
    // Runs AFTER the shortcut loop so a user rebind of Shift+Enter still wins.
    // Backspace/Delete over a selection in the line being typed deletes the
    // selection, as ⌘X does without copying. Apps that draw their own
    // selection (Claude Code) already do this; Codex leaves selection to the
    // terminal and would just delete the character at its cursor.
    if (
      (event.key === "Backspace" || event.key === "Delete") &&
      !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
      term.hasSelection()
    ) {
      const range = term.getSelectionPosition();
      const keys = range && cutKeystrokes(term.buffer.active, range);
      if (keys) {
        event.preventDefault();
        event.stopPropagation();
        term.clearSelection();
        term.input(keys);
        return false;
      }
    }
    if (isShiftEnterNewline(event)) {
      // Returning false alone only skips xterm's encoding; without
      // preventDefault the keystroke would also land in xterm's hidden
      // textarea as a stray newline, and without stopPropagation it would
      // keep bubbling to the app-level shortcut listener.
      event.preventDefault();
      event.stopPropagation();
      const live = sessions.get(id);
      if (live) {
        if (!((sshTarget || tmuxSession) && live.ended)) appSelection = null;
        deliverTerminalInput(id, live, live.term, sshTarget, SHIFT_ENTER_DATA, false);
      }
      return false;
    }
    return true;
  });

  const pendingOutput: string[] = [];
  let restoreVersion = 0;
  let restoreTask = Promise.resolve();
  const replay = (snapshot: TerminalSnapshot) => {
    const version = ++restoreVersion;
    session.restoring = true;
    clearAgentIdleTimer(id);
    // Each connection starts with the server's complete screen. A replacement
    // snapshot supersedes queued output from the previous connection.
    pendingOutput.length = 0;
    // A mid-session snapshot only changes the scrollback (a tmux pane's), so
    // keeping the distance from the bottom keeps the same text in view.
    let fromBottom = 0;
    restoreTask = restoreTask.then(() => {
      fromBottom = term.buffer.active.baseY - term.buffer.active.viewportY;
      return restoreTerminalSnapshot(term, snapshot, true);
    });
    void restoreTask.then(() => {
      if (version !== restoreVersion || sessions.get(id) !== session) return;
      session.restoring = false;
      if (fromBottom > 0) {
        const line = Math.max(0, term.buffer.active.baseY - fromBottom);
        term.scrollToLine(line);
        if (session.lockedViewportY !== null) session.lockedViewportY = line;
      }
      fitSession(id);
      // A quiet tmux pane may never write again after its snapshot. If
      // newer bytes arrived, their write callbacks will check the live screen.
      if (!pendingOutput.length) completeAgentActivityIfIdle(id);
      else for (const data of pendingOutput.splice(0)) writeSessionData(id, data);
    });
  };
  // Make URLs open on Cmd+click. The custom provider also joins links hard-
  // wrapped by rich CLI output, which xterm's stock addon cannot do.
  registerWebLinks(term);
  // Let programs copy to the local clipboard via OSC 52 — the only copy channel
  // that survives SSH, and how agent CLIs expect "copy" to work. Write-only.
  let appSelection: string | null = null;
  registerOsc52(term, (text) => {
    // A mouse-tracking app (Claude Code, …) draws its own selection and copies
    // it this way; remember it so ⌘X can cut it (see the `cut` listener).
    appSelection = term.modes.mouseTrackingMode !== "none" ? text : null;
    return writeClipboard(text);
  });
  // Local file paths (including relative ones like `src/foo.ts`) are verified
  // and resolved by the server against this shell's live cwd. If the server
  // can't answer (demo mode, old server), fall back to trusting absolute
  // paths unverified so links don't disappear entirely.
  if (!sshTarget) {
    registerLocalPathLinks(term, async (paths) => {
      const fallback = () => paths.map((p) => (/^(?:\/|~\/|[A-Za-z]:[\\/])/.test(p) ? p : null));
      if (isDemo) return fallback();
      try {
        const res = await fetch(`${apiUrl()}/api/resolve-paths`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session: id, paths }),
        });
        if (!res.ok) return fallback();
        const payload = await readJsonResponse(res);
        return Array.isArray(payload.resolved) ? payload.resolved : fallback();
      } catch {
        return fallback();
      }
    });
  }

  // Reconnecting with the same session id spawns a fresh shell server-side
  // once the old one has exited (see apps/server's ptySessions registry) —
  // so "restart" just means opening a new backend for the same id.
  const spawnBackend = (): ITerminalBackend =>
    isDemo
      ? new DemoBackend(id)
      : new WebSocketBackend(WS_URL, {
          session: id,
          restore: "1",
          cwdFrom: cwdFrom?.length ? cwdFrom.join(",") : undefined,
          ssh: sshTarget,
          tmux: tmuxSession,
        });

  const initialBackend = spawnBackend();
  const session: Session = {
    el,
    term,
    pasteUndo: new PasteUndo(),
    fit,
    search,
    backend: initialBackend,
    opened: false,
    restoring: false,
    followOutput: true,
    bottomFramePending: false,
    lockedViewportY: null,
    manualScrollUntil: 0,
    wheel: new WheelLineAccumulator(),
    spawnedAt: Date.now(),
    restartAttempts: 0,
    reconnectTimer: null,
    reconnectAttempts: 0,
    presized: false,
    ended: false,
    connectionState: sshTarget || tmuxSession ? "connecting" : undefined,
    contentVersion: 0,
    sshTarget,
    tmuxSession,
    defaultColorProbeTail: "",
    blockedDefaultColorReplies: 0,
    blockedDefaultColorRepliesUntil: 0,
  };
  sessions.set(id, session);
  refreshOnSymbolsFontLoad();
  if (sshTarget) notifyConnectionStatus();

  const wireBackend = (b: ITerminalBackend) => {
    b.onRestore?.(replay);
    b.onData((data) => {
      const probeWindow = (session.defaultColorProbeTail + data).slice(-160);
      const queryMask = defaultColorQueryMask(data);
      if (
        queryMask &&
        (agentSessionKinds.get(id) === "codex" ||
          isCodexStartupDefaultColorProbe(probeWindow))
      ) {
        // Codex caches this answer for the life of the TUI. Withholding it
        // makes Codex render against terminal-default colors, which xterm can
        // safely retint when Termany switches between dark and light themes.
        session.blockedDefaultColorReplies |= queryMask;
        session.blockedDefaultColorRepliesUntil = Date.now() + 1_000;
      }
      session.defaultColorProbeTail = probeWindow;
      if ((sshTarget || tmuxSession) && session.connectionState !== "connected") {
        session.connectionState = "connected";
        notifyConnectionStatus();
      }
      session.contentVersion++;
      updateAgentActivityFromOutput(id, data);
      // Live output only — a replayed history tail would advertise the URL of
      // a dev server that died with the previous run.
      noteSessionOutput(id, data);
      if (session.restoring) {
        pendingOutput.push(data);
        return;
      }
      writeSessionData(id, data);
    });
    b.onExit((reason, exit, detail) => {
      if (session.backend !== b) return;
      if (agentActivities.has(id)) setAgentActivity(id, reason ? "error" : "done");
      if (sshTarget || tmuxSession) {
        session.ended = true;
        session.connectionState = "disconnected";
        notifyConnectionStatus();
        // A clean tmux exit returns to the host shell; a plain SSH exit goes
        // local. A dropped link keeps its destination and waits for Enter.
        if (!reason && !detail?.displaced && sshExitDisposition(exit) === "go-local") {
          window.dispatchEvent(new CustomEvent(SSH_EXIT_EVENT, { detail: { paneId, sshTarget, tmuxSession } }));
          return;
        }
        // A tmux session outlives the link, so reattach it on our own. Not
        // when another connection displaced this one: that client owns it now.
        const retrying = tmuxSession && !detail?.displaced;
        if (retrying && Date.now() - session.spawnedAt > TMUX_RECONNECT_HEALTHY_MS) session.reconnectAttempts = 0;
        const delay = retrying ? tmuxReconnectDelay(session.reconnectAttempts) : null;
        if (delay === null || session.reconnectAttempts === 0) {
          const message = translate(getLanguage(), reason ? "ssh.sessionError" : "ssh.sessionEnded", reason ? { reason } : undefined);
          term.write(`\r\n\x1b[2m[${message}]\x1b[0m\r\n`);
        }
        if (delay !== null) scheduleTmuxReconnect(session, delay);
        return;
      }
      // A truthy reason means the WebSocket itself couldn't connect, which
      // already exhausted its own retry budget (see WebSocketBackend) before
      // giving up — not worth immediately repeating that losing battle, and
      // the shell never ran, so there is nothing to conclude about intent.
      if (reason) {
        term.write(`\r\n\x1b[2m[session ended: ${reason}]\x1b[0m\r\n`);
        return;
      }
      const aliveMs = Date.now() - session.spawnedAt;
      if (aliveMs > RESTART_HEALTHY_MS) session.restartAttempts = 0;
      // The user ended this shell on purpose (`exit`, Ctrl+D), so take the pane
      // with it the way every other terminal does. Only the pane's FOREGROUND
      // session gets that treatment: a local shell idling behind a visible SSH
      // session must stay alive, or switching back would land on a dead pane.
      if (
        shellExitDisposition(exit, aliveMs) === "close-pane" &&
        activeSessionByPane.get(paneId) === id
      ) {
        window.dispatchEvent(new CustomEvent(SHELL_EXIT_EVENT, { detail: { paneId } }));
        return;
      }
      if (session.restartAttempts >= MAX_AUTO_RESTARTS) {
        term.write(`\r\n\x1b[2m[session ended]\x1b[0m\r\n`);
        return;
      }
      session.restartAttempts++;
      // `?1047l` leaves a stale alternate screen without `?1049l`'s cursor
      // restore, and is a no-op on the normal screen.
      term.write(`\x1b[?1047l${STALE_MODE_RESET}\r\n\x1b[2m[session ended — starting a new shell]\x1b[0m\r\n`);
      const next = spawnBackend();
      session.backend = next;
      session.spawnedAt = Date.now();
      wireBackend(next);
    });
    // Replacement PTYs start at 80x24 even when the existing xterm grid is
    // taller. With no layout change, ResizeObserver will never send a resize.
    // Seed every replacement connection, including detached/background panes,
    // with the last fitted grid; WebSocketBackend queues it until open.
    if (session.opened || session.presized) b.resize(term.cols, term.rows);
  };
  wireBackend(initialBackend);

  session.restart = () => {
    if (!session.ended) return;
    if (session.reconnectTimer !== null) window.clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
    session.ended = false;
    session.connectionState = "connecting";
    notifyConnectionStatus();
    term.write(`\x1b[?1047l${STALE_MODE_RESET}`); // see the auto-restart above
    const next = spawnBackend();
    session.backend = next;
    session.spawnedAt = Date.now();
    wireBackend(next);
  };

  term.onData((data) => {
    if (IME_DEBUG) imeLog(`→PTY ${JSON.stringify(data)}`);
    if (session.blockedDefaultColorReplies) {
      if (Date.now() <= session.blockedDefaultColorRepliesUntil) {
        const filtered = filterDefaultColorReplies(data, session.blockedDefaultColorReplies);
        session.blockedDefaultColorReplies = filtered.pendingMask;
        data = filtered.data;
        if (!data) return;
      } else {
        session.blockedDefaultColorReplies = 0;
      }
    }
    // Any keystroke may move or clear the app's selection; mouse reports
    // (hover, wheel) leave it alone.
    if (!((sshTarget || tmuxSession) && session.ended) && !data.startsWith("\x1b[<") && !data.startsWith("\x1b[M")) appSelection = null;
    deliverTerminalInput(id, session, term, sshTarget, data);
  });

  // Select-to-copy only after an actual selection gesture. The old listener
  // copied on EVERY mouseup while any selection existed, so a plain click,
  // right-click, or clicking an old selection silently overwrote the system
  // clipboard. A small movement threshold also filters trackpad/mouse jitter.
  const SELECTION_DRAG_PX = 4;
  let selectionGesture: {
    x: number;
    y: number;
    dragged: boolean;
    clickCount: number;
  } | null = null;
  el.addEventListener("mousedown", (event) => {
    session.pasteUndo.clear();
    appSelection = null; // a click clears or restarts the app's selection
    if (event.button !== 0) {
      selectionGesture = null;
      return;
    }
    selectionGesture = {
      x: event.clientX,
      y: event.clientY,
      dragged: false,
      clickCount: event.detail,
    };
  });
  el.addEventListener("mousemove", (event) => {
    if (!selectionGesture || !(event.buttons & 1)) return;
    const dx = event.clientX - selectionGesture.x;
    const dy = event.clientY - selectionGesture.y;
    if (dx * dx + dy * dy >= SELECTION_DRAG_PX * SELECTION_DRAG_PX) {
      selectionGesture.dragged = true;
    }
  });
  el.addEventListener("mouseup", (event) => {
    const gesture = selectionGesture;
    selectionGesture = null;
    if (event.button !== 0 || !gesture) return;
    // Double/triple click deliberately selects a word/line without dragging.
    if (!gesture.dragged && gesture.clickCount < 2) return;
    const sel = term.getSelection();
    // Use trim only as an emptiness check. Copy the original selection so
    // meaningful indentation and line breaks are preserved.
    if (sel.trim()) void writeClipboard(sel);
  });

  // ⌘X: copy the selection, and when it lies in the command being typed,
  // also delete it from the shell's input line (see cutKeystrokes). ⌘X arrives
  // as a native cut on xterm's hidden textarea, whose own selection is empty —
  // WebKit only enables Edit → Cut there if `beforecut` is cancelled.
  el.addEventListener("beforecut", (event) => {
    if (term.hasSelection() || appSelection !== null) event.preventDefault();
  });
  el.addEventListener("cut", (event) => {
    const range = term.getSelectionPosition();
    if (!range) {
      // The selection lives in the app, which already copied it over OSC 52;
      // Backspace is how such apps delete a selection.
      if (appSelection === null) return;
      event.preventDefault();
      event.clipboardData?.setData("text/plain", appSelection);
      appSelection = null;
      term.input("\x7f");
      return;
    }
    event.preventDefault();
    event.clipboardData?.setData("text/plain", term.getSelection());
    const keys = cutKeystrokes(term.buffer.active, range);
    if (!keys) return;
    term.clearSelection();
    term.input(keys);
  });

  // Paste image blobs as file paths, which agent CLIs turn into image chips.
  // SSH panes upload to their remote host so the agent can read the image.
  // Duplicate-fire guard: swallow a second image paste while one is still
  // uploading or within a short cooldown — key auto-repeat on a held ⌘V (and
  // any double-dispatched event) otherwise inserts the same screenshot twice.
  let imagePasteBusyUntil = 0;
  el.addEventListener(
    "paste",
    (e) => {
      const images = pastedImages(e);
      if (!images.length) {
        const text = e.clipboardData?.getData("text/plain");
        if (text) {
          e.preventDefault();
          e.stopPropagation();
          pasteIntoSession(id, text);
        }
        return;
      }
      if (isDemo) return; // no upload endpoint
      e.preventDefault();
      // Also stop xterm's own paste handler (it ignores defaultPrevented and
      // pastes any text/plain flavor riding along with the image — e.g. the
      // source file path when copying from WeChat/Preview/browsers — which
      // otherwise lands in the prompt as a SECOND image reference).
      e.stopPropagation();
      if (Date.now() < imagePasteBusyUntil) return;
      imagePasteBusyUntil = Date.now() + 1000;
      void (async () => {
        const upload = sshTarget
          ? (file: File) => uploadClipboardImageToRemote(id, file)
          : uploadClipboardImage;
        const settled = await Promise.allSettled(images.map(upload));
        const paths = settled
          .filter((result): result is PromiseFulfilledResult<string> => result.status === "fulfilled")
          .map((result) => result.value);
        // Deliver through xterm's paste pipeline, NOT as raw keystrokes: apps
        // with bracketed paste on (claude, codex, vim, modern shells) then
        // receive ONE paste event. Agent CLIs can recognize pasted image paths
        // and render [Image #N] chips instead of echoing raw temp paths.
        if (paths.length) {
          pasteIntoSession(id, `${paths.join(" ")} `);
        } else {
          const reason = settled.find(
            (result): result is PromiseRejectedResult => result.status === "rejected"
          )?.reason;
          const msg = reason instanceof Error ? reason.message : String(reason ?? "unknown error");
          term.write(`\r\n\x1b[31m[termany] failed to paste image: ${msg}\x1b[0m\r\n`);
        }
      })();
    },
    true
  );

  return session;
}

/**
 * WKWebView/Safari IME fix: SHIFTED full-width punctuation from a CJK IME
 * (？ ： etc.) arrives as keydown keyCode 229 + an `insertText` input event,
 * with NO composition events. xterm's 229 fallback snapshots the textarea on
 * keydown and diffs it a tick later — on WebKit that diff runs one keystroke
 * LATE, so each press shows the PREVIOUS character ("press twice to type").
 * Catch exactly that shape ourselves: forward the inserted text and clear the
 * textarea so xterm's late diff finds nothing to (re)send. Unshifted marks
 * (，。) use real keycodes and normal pinyin uses composition events — both
 * are skipped here and keep working through xterm's own paths.
 */
function fixWebkitImeDirectInsert(term: Terminal) {
  if (!isMacWebKit() || !term.textarea) return;
  const ta = term.textarea;
  const MODIFIERS = new Set([16, 17, 18, 91, 93]); // shift ctrl alt meta(L/R)
  let composing = false;
  let compositionEndedAt = 0;
  let lastRealKeydownAt = 0; // any non-modifier, non-229 keydown

  ta.addEventListener(
    "keydown",
    (e) => {
      if (e.keyCode !== 229 && !MODIFIERS.has(e.keyCode)) lastRealKeydownAt = performance.now();
    },
    true
  );
  ta.addEventListener("compositionstart", () => (composing = true), true);
  ta.addEventListener(
    "compositionend",
    () => {
      composing = false;
      compositionEndedAt = performance.now();
    },
    true
  );
  // Intercept at BEFOREINPUT — it precedes xterm's own `input` listener, so
  // cancelling here means the character never reaches the textarea and xterm
  // never sees an input event: exactly one copy goes to the PTY, ours.
  ta.addEventListener(
    "beforeinput",
    (e) => {
      const ev = e as InputEvent;
      if (ev.inputType !== "insertText" || !ev.data) return; // compositions, paste, deletes…
      if (composing || ev.isComposing || performance.now() - compositionEndedAt < 150) {
        imeLog("fix:skip composition window");
        return;
      }
      // A normal keystroke's keydown → beforeinput chain is sub-millisecond.
      // An IME direct insert has NO real keydown before it (WebKit delivers
      // its keyCode-229 keydown AFTER the input events), so any gap means IME.
      if (performance.now() - lastRealKeydownAt < 30) {
        imeLog(`fix:skip normal-typing ${JSON.stringify(ev.data)}`);
        return;
      }
      ev.preventDefault();
      imeLog(`fix:SEND ${JSON.stringify(ev.data)}`);
      term.input(ev.data, true);
    },
    true
  );
}

/**
 * macOS IME fix: switching input source mid-composition (e.g. Pinyin → ABC,
 * often bound to a bare Shift press) abandons the pending syllable without
 * reliably firing `compositionend` first. xterm's CompositionHelper is left
 * thinking composition is still open, so when the very next ordinary keydown
 * arrives (the first English letter typed after the switch), it "finalizes"
 * the stale composition immediately — see CompositionHelper.keydown(), which
 * flushes `textarea.value.substring(start, end)` straight to the PTY. On
 * WebKit that leftover slice is often just a bare space (macOS's TSM commits
 * an empty marked-text run as one space rather than nothing), which lands in
 * the shell as a real, untyped character — Backspace looks broken because the
 * cursor position the user expects and the one the phantom char sits at have
 * already diverged by the time they notice it.
 *
 * xterm's own comment on that immediate-finalize branch says it exists
 * "mainly... for the case where enter is pressed" (commit before the command
 * runs) — so any OTHER real key hitting that branch while still marked as
 * composing is the abandoned-composition bug, not a legitimate flow. Wipe the
 * textarea just before xterm reads it so the flush sends nothing instead of
 * the stale leftover. Registered on `document` (an ancestor of the textarea)
 * so it runs before xterm's own capture-phase listener on the textarea
 * itself — capture-phase listeners on ancestors always run first, regardless
 * of attach order.
 */
function fixAbandonedImeFinalize(term: Terminal) {
  if (!isMacWebKit() || !term.textarea) return;
  const ta = term.textarea;
  const MODIFIERS = new Set([16, 17, 18, 91, 93]); // shift ctrl alt meta(L/R)
  let composing = false;

  ta.addEventListener("compositionstart", () => (composing = true), true);
  ta.addEventListener("compositionend", () => (composing = false), true);

  document.addEventListener(
    "keydown",
    (e) => {
      if (!composing || e.target !== ta) return;
      composing = false;
      if (e.keyCode === 229 || MODIFIERS.has(e.keyCode) || e.key === "Enter") return;
      imeLog(`fix:drop-abandoned-composition before ${JSON.stringify(e.key)} ta=${JSON.stringify(ta.value)}`);
      ta.value = "";
    },
    true
  );
}

/**
 * Attach the session's element into `host` and open the terminal (once).
 *
 * Attaching deliberately does NOT focus. A tab switch or split collapse mounts
 * several sessions at once, and mount order must never decide which one owns
 * the keyboard. React reconciles the one canonical store focus after attach
 * and at the SplitView level instead.
 */
export function attachSession(
  id: string,
  host: HTMLElement,
  cwdFrom?: string[],
  sshTarget?: string,
  paneId = id,
  tmuxSession?: string,
) {
  setActiveSession(paneId, id);
  let owned = sessionIdsByPane.get(paneId);
  if (!owned) {
    owned = new Set();
    sessionIdsByPane.set(paneId, owned);
  }
  owned.add(id);
  const s = getSession(id, cwdFrom, sshTarget, paneId, tmuxSession);
  // Remounting a pane must not bypass a scheduled retry or an exhausted budget.
  if (sshTarget && !tmuxSession && s.ended) s.restart?.();
  host.appendChild(s.el);
  if (!s.opened) {
    s.term.open(s.el); // el is now in the document — renderer initialises correctly
    let codexSelection: { dispose(): void } | undefined;
    s.term.loadAddon({
      activate: term => { codexSelection = installCodexSelection(term, () => activeAgentKind(paneId) === "codex"); },
      dispose: () => codexSelection?.dispose(),
    });
    if (s.term.textarea) applyTextInputProps(s.term.textarea);
    // macOS 26.5+ has a WKWebView/Safari WebGL regression that leaves old
    // terminal frames composited over new ones. Canvas 2D is xterm's supported
    // accelerated fallback and also clears transparent theme backgrounds
    // correctly. Other engines keep the faster WebGL renderer.
    if (isMacWebKit()) {
      try {
        s.term.loadAddon(new CanvasAddon());
      } catch {
        /* no Canvas 2D available — DOM renderer still works */
      }
    } else {
      // WebGL must be loaded AFTER open(). If the GPU context is lost (driver
      // reset / tab backgrounded), dispose so xterm falls back to DOM.
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        // A page merge in the shared atlas rewrites glyph coordinates out from
        // under every pane that isn't rendering right now, which is what makes
        // text come back as the wrong characters until the pane is resized.
        onAtlasPagesMerged(webgl, () => glyphAtlasRepairer.requestRepair());
        s.term.loadAddon(webgl);
      } catch {
        /* no WebGL available — DOM renderer still works */
      }
    }
    fixWebkitImeDirectInsert(s.term);
    fixAbandonedImeFinalize(s.term);
    fixWebkitGtkImeComposition(s.term, imeLog);
    traceImeEvents(s.term);
    s.term.attachCustomWheelEventHandler((ev) => handleWheelScroll(id, ev));
    s.term.onScroll(() => {
      const scrollState = readScrollState(s.term);
      // Only a scroll inside the user's wheel window may change follow mode.
      // Output-driven TUI redraws also emit onScroll; allowing those to set
      // followOutput=true is what used to pull readers back to the bottom.
      if (Date.now() < s.manualScrollUntil) {
        s.followOutput = scrollState.atBottom;
        s.lockedViewportY = scrollState.atBottom ? null : s.term.buffer.active.viewportY;
      } else if (s.followOutput) {
        s.lockedViewportY = null;
      }
      notifyScrollState(id);
    });
    s.opened = true;
  }
  fitSession(id);
  const queued = pendingCommands.get(paneId) ?? pendingCommands.get(id);
  if (queued?.length) {
    pendingCommands.delete(paneId);
    pendingCommands.delete(id);
    window.setTimeout(() => {
      for (const command of queued) sendCommand(id, command);
    }, 50);
  }
}

export function scrollSessionToTop(id: string) {
  id = activeSessionId(id);
  const session = sessions.get(id);
  if (!session) return;
  session.followOutput = false;
  session.lockedViewportY = 0;
  session.term.scrollToTop();
  notifyScrollState(id);
}

export function scrollSessionToBottom(id: string) {
  id = activeSessionId(id);
  const session = sessions.get(id);
  if (!session) return;
  session.followOutput = true;
  session.lockedViewportY = null;
  settleSessionAtBottom(id, true);
}

/** Detach from the DOM but keep the session (and its shell) alive. */
export function detachSession(id: string, host: HTMLElement) {
  const s = sessions.get(id);
  if (s && s.el.parentNode === host) host.removeChild(s.el);
}

/** Refit to the current container size and tell the PTY the new dimensions. */
export function fitSession(id: string) {
  id = activeSessionId(id);
  const s = sessions.get(id);
  if (!s || !s.opened || s.restoring) return;
  // A minimized/hidden window lays out as (near-)zero size. Fitting then
  // clamps the terminal to FitAddon's 2x1 minimum, which reflows the live
  // screen into scrollback (and mangles ConPTY's buffer) — the "current
  // screen is blank after showing the window again" bug. Skip degenerate
  // measurements; the ResizeObserver fires a real fit once the layout is back.
  if (s.el.isConnected && (s.el.clientWidth < 5 || s.el.clientHeight < 5)) return;
  try {
    s.fit.fit();
    s.backend.resize(s.term.cols, s.term.rows);
    if (!s.followOutput && s.lockedViewportY !== null) {
      s.term.scrollToLine(Math.min(s.lockedViewportY, s.term.buffer.active.baseY));
    }
  } catch {
    /* container not laid out yet */
  }
}

export function focusSession(id: string) {
  id = activeSessionId(id);
  // In the landing-page demo iframe, programmatic focus on load would steal
  // the visitor's keyboard/scroll — hold off until they click into the demo.
  if (isDemo && !demoInteracted()) return;
  const session = sessions.get(id);
  if (!session) return;
  setSessionCursorFocused(session, true);
  session.term.focus();
}

function refreshSessionAfterLayout(id: string, expected: Session) {
  // A split changes the old pane's dimensions in the same commit that moves
  // focus to the new pane. WKWebView can coalesce xterm's blur repaint with
  // the ResizeObserver-driven fit and leave the old WebGL cursor pixels on the
  // canvas even though its textarea is correctly blurred. Wait until layout
  // and the queued fit have both had a frame, then redraw from current focus
  // state. Checking identity keeps a delayed callback away from disposed or
  // replacement sessions.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const latest = sessions.get(id);
      if (latest !== expected || !latest.opened) return;
      latest.term.refresh(0, latest.term.rows - 1);
    });
  });
}

function blurRuntimeSession(id: string, session: Session) {
  const hadDomFocus = session.term.element?.classList.contains("focus") ?? false;
  const cursorChanged = setSessionCursorFocused(session, false);
  session.term.blur();
  if (!session.opened || (!hadDomFocus && !cursorChanged)) return;
  session.term.refresh(0, session.term.rows - 1);
  refreshSessionAfterLayout(id, session);
}

/** Immediately remove keyboard focus, then clear any post-resize cursor pixels. */
export function blurSession(id: string) {
  id = activeSessionId(id);
  const session = sessions.get(id);
  if (session) blurRuntimeSession(id, session);
}

/**
 * Reconcile xterm's imperative DOM focus from the one canonical pane id.
 *
 * Splitting mounts the new terminal and updates the old PaneSlot in the same
 * React commit. Independent pane effects have no useful ordering guarantee;
 * focusing the new textarea before blurring the old one can make WebKit move
 * `document.activeElement` without giving xterm's old WebGL renderer the blur
 * transition that stops its cursor. A single coordinator makes the ordering
 * explicit and also clears a terminal left focused in a background tab.
 */
export function reconcileTerminalFocus(focusedPaneId?: string) {
  const focusedSessionId = focusedPaneId ? activeSessionId(focusedPaneId) : undefined;
  for (const [id, session] of sessions) {
    if (id !== focusedSessionId) blurRuntimeSession(id, session);
  }
  if (focusedSessionId) focusSession(focusedSessionId);
}

/**
 * Clear the screen (⌘K) by sending Ctrl+L (0x0c) to the PTY, the same as a
 * real terminal — NOT `term.clear()`. That call unilaterally keeps only the
 * cursor's current row and discards the rest of xterm's buffer, which desyncs
 * any program that tracks its own layout for relative-cursor redraws (shells'
 * multi-line prompts, and especially full-screen-ish TUIs like claude/codex
 * that repaint via "move cursor up N, erase, redraw" — see incident where
 * this broke mid-conversation rendering). Ctrl+L instead asks whatever's
 * actually running to redraw itself, so it can never get out of sync with
 * what's really on screen: readline's clear-screen for a plain shell, or the
 * TUI's own repaint if one is in front.
 */
export function clearSession(id: string) {
  id = activeSessionId(id);
  sessions.get(id)?.backend.write("\x0c");
}

/**
 * Scrollback search (⌘F). Highlights every hit and moves the viewport to one
 * of them; `dir` picks which way the next match is taken from the current one.
 * Returns whether anything matched, so the find bar can flag a dead query.
 */
const SEARCH_DECORATIONS = {
  matchOverviewRuler: "#f2c94c",
  activeMatchColorOverviewRuler: "#f2994a",
  matchBackground: "#5a4a1f",
  activeMatchBackground: "#a06a12",
};

// Remembered so ⌘G / ⌘⇧G can step through the previous query with the find
// bar closed — the same "find next without reopening find" every editor has.
let lastQuery = "";

export function findInSession(id: string, term: string, dir: "next" | "prev" = "next"): boolean {
  id = activeSessionId(id);
  const s = sessions.get(id);
  if (!s) return false;
  if (!term) {
    s.search.clearDecorations();
    return true;
  }
  lastQuery = term;
  const opts = { decorations: SEARCH_DECORATIONS, regex: false, caseSensitive: false };
  return dir === "next" ? s.search.findNext(term, opts) : s.search.findPrevious(term, opts);
}

/** Step through the last query again (⌘G / ⌘⇧G). No-op if nothing searched yet. */
export function repeatFind(id: string, dir: "next" | "prev"): boolean {
  return lastQuery ? findInSession(id, lastQuery, dir) : false;
}

/** Drop search highlighting — called when the find bar closes. */
export function clearSessionSearch(id: string) {
  id = activeSessionId(id);
  sessions.get(id)?.search.clearDecorations();
}

/**
 * Subscribe to match counts for the find bar's "3/17" readout. xterm reports
 * -1 for both while a large buffer is still being scanned.
 */
export function onSearchResults(
  id: string,
  cb: (r: { index: number; count: number }) => void
): () => void {
  id = activeSessionId(id);
  const s = sessions.get(id);
  if (!s) return () => {};
  const sub = s.search.onDidChangeResults((r) => cb({ index: r.resultIndex, count: r.resultCount }));
  return () => sub.dispose();
}

function configuredAgentForCommand(command: string) {
  const inputs = command
    .split(/\s*(?:&&|;)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  return loadAgentConfigs()
    .filter((agent) => agent.command.trim())
    .sort((a, b) => b.command.trim().length - a.command.trim().length)
    .find((agent) => {
      const configured = agent.command.trim();
      return inputs.some(
        (input) =>
          input === configured ||
          (input.startsWith(configured) &&
            /^\s/.test(input.slice(configured.length))),
      );
    });
}

async function performSendCommand(id: string, input: ShellCommand): Promise<void> {
  const session = sessions.get(id);
  if (!session) return;
  const command = typeof input === "string" ? input : input.resume;
  const agent = configuredAgentForCommand(command);
  if (agent) {
    agentSessionKinds.set(id, agent.id);
    startLocalAgentActivity(id, agent.id);
    // Register before the command can emit a completion transition.
    await registerRemoteAgentActivity(id, agent.id, typeof input !== "string");
    if (sessions.get(id) !== session) return;
  }
  clearAgentIdleTimer(id);
  session.backend.write(`${command}\r`);
}

/**
 * Type a command into the session's shell and press Enter, as if the user
 * had. Agent launch commands register yellow before they can produce output.
 */
export function sendCommand(id: string, command: ShellCommand): Promise<void> {
  id = activeSessionId(id);
  const previous = commandSendChains.get(id) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(() => performSendCommand(id, command));
  commandSendChains.set(id, run);
  const cleanup = () => {
    if (commandSendChains.get(id) === run) commandSendChains.delete(id);
  };
  void run.then(cleanup, cleanup);
  return run;
}

export function queueCommand(id: string, command: string) {
  if (sessions.has(activeSessionId(id))) {
    void sendCommand(id, command);
    return;
  }
  pendingCommands.set(id, [...(pendingCommands.get(id) ?? []), command]);
}

/**
 * Queue a command until a real shell prompt is visible. Fresh interactive
 * shells may pause inside startup scripts (for example oh-my-zsh's update
 * question); sending on a fixed timer lets that prompt consume the command's
 * first character and leaves `url ...` where `curl ...` was intended.
 */
export function queueCommandWhenShellReady(id: string, command: ShellCommand) {
  id = activeSessionId(id);
  shellReadyCommands.set(id, [...(shellReadyCommands.get(id) ?? []), command]);
  flushShellReadyCommands(id);
}

function flushShellReadyCommands(id: string) {
  const queued = shellReadyCommands.get(id);
  if (!queued?.length || !shellPromptVisible(sessionVisibleText(id))) return;
  shellReadyCommands.delete(id);
  for (const command of queued) void sendCommand(id, command);
}

/** Insert text at the cursor via xterm's paste pipeline — same path clipboard
 *  image paste uses (see the `paste` listener above), so apps with bracketed
 *  paste on (vim, claude, modern shells) see it as one paste, not typed
 *  keystrokes. Used for dropping a file/folder from Finder onto the pane. */
export function pasteIntoSession(id: string, text: string) {
  id = activeSessionId(id);
  const session = sessions.get(id);
  session?.pasteUndo.paste(text, (value) => session.term.paste(value));
}

function undoTerminalSession(id: string) {
  const session = sessions.get(id);
  if (!session || session.ended) return;
  const visible = sessionVisibleText(id);
  const codex = !shellPromptVisible(visible) &&
    (detectAgent(visible) === "codex" || agentSessionKinds.get(id) === "codex");
  if (codex) {
    const keys = session.pasteUndo.takeCodexUndo(textBeforeCursor(session.term.buffer.active));
    if (keys) session.term.input(keys, true);
    return;
  }
  // Readline/ZLE own shell undo. Ctrl+Z would suspend the foreground job.
  session.pasteUndo.clear();
  session.term.input("\x1f", true);
}

/** Native Edit → Undo must reach the terminal instead of its empty textarea. */
export function undoFocusedTerminal(): boolean {
  for (const [id, session] of sessions) {
    if (!session.el.contains(document.activeElement)) continue;
    undoTerminalSession(id);
    return true;
  }
  return false;
}

/**
 * Hand local paths to the active session's backend to upload. The server picks
 * the transfer protocol and only honors this on SSH sessions; local panes show
 * a refusal line instead of swallowing the drop.
 */
export function uploadFilesToSession(id: string, paths: string[]) {
  id = activeSessionId(id);
  if (!paths.length) return;
  sessions.get(id)?.backend.uploadFiles(paths);
}

export function sessionUsesAlternateBuffer(id: string): boolean {
  id = activeSessionId(id);
  return sessions.get(id)?.term.buffer.active.type === "alternate";
}

export function sessionLooksLikeAgentInput(id: string): boolean {
  id = activeSessionId(id);
  const session = sessions.get(id);
  if (!session) return false;
  // Full-screen TUIs conventionally use the alternate buffer. This is the
  // strongest vendor-neutral signal available from a terminal emulator.
  if (session.term.buffer.active.type === "alternate") return true;
  const visible = sessionVisibleText(id);
  if (AGENT_RE.test(visible)) return true;
  // Some chat TUIs (FastClaw included) deliberately stay in the normal
  // buffer. Recognize their visible input row directly instead of requiring
  // the command or product name to be registered with Termany.
  return agentInputPromptVisible(visible);
}

function sessionVisibleText(id: string): string {
  const session = sessions.get(id);
  if (!session) return "";
  return readAgentScreen(session.term).visible;
}

/** The visible screen reduced to what only real work could have changed. */
function sessionScreenSignature(id: string): string {
  return screenSignature(sessionVisibleText(id), sessionCursorLine(id));
}

function sessionCursorLine(id: string): string {
  const session = sessions.get(id);
  if (!session) return "";
  return readAgentScreen(session.term).cursorLine;
}

/** Permanently destroy a session — only when the user closes the pane/tab. */
export function disposeSession(id: string) {
  const s = sessions.get(id);
  if (s) {
    if (s.reconnectTimer !== null) window.clearTimeout(s.reconnectTimer);
    s.backend.dispose();
    s.term.dispose();
    s.el.remove();
    sessions.delete(id);
  }
  notifyConnectionStatus();
  clearAgentIdleTimer(id);
  agentIdleReports.delete(id);
  agentResumeReports.delete(id);
  agentIdleWatchers.delete(id);
  agentReportedInactiveEpochs.delete(id);
  agentRetractableEpochs.delete(id);
  agentTaskStartScreens.delete(id);
  terminalInputSendChains.delete(id);
  commandSendChains.delete(id);
  shellReadyCommands.delete(id);
  const activityChanged = agentActivities.delete(id);
  const presenceChanged = agentActiveSessions.delete(id);
  if (activityChanged || presenceChanged) notifyAgentActivity();
  agentSessionKinds.delete(id);
  forgetSessionUrls(id);
  if (isDemo) return;
  // Drop its persisted restore data — a closed pane should not come back.
  fetch(`${apiUrl()}/api/forget`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [id] }),
  }).catch(() => {});
}

/** Whether a pane has attached a shell (local or SSH) in this window. */
export function paneHasShell(paneId: string): boolean {
  return (sessionIdsByPane.get(paneId)?.size ?? 0) > 0;
}

/** Close every cached local/SSH session owned by a pane.
 * Resolves after the server forgets the shells, so callers replacing a
 * terminal can wait before reconnecting with the same session id. */
export function disposePaneSessions(paneId: string) {
  const ids = [...(sessionIdsByPane.get(paneId) ?? new Set([paneId]))];
  activeSessionByPane.delete(paneId);
  sessionIdsByPane.delete(paneId);
  pendingCommands.delete(paneId);
  shellReadyCommands.delete(paneId);
  for (const id of ids) {
    const s = sessions.get(id);
    if (s) {
      if (s.reconnectTimer !== null) window.clearTimeout(s.reconnectTimer);
      s.backend.dispose();
      s.term.dispose();
      s.el.remove();
      sessions.delete(id);
    }
    shellReadyCommands.delete(id);
    clearAgentIdleTimer(id);
    agentIdleReports.delete(id);
    agentResumeReports.delete(id);
    agentIdleWatchers.delete(id);
    agentReportedInactiveEpochs.delete(id);
    agentRetractableEpochs.delete(id);
    agentTaskStartScreens.delete(id);
    terminalInputSendChains.delete(id);
    commandSendChains.delete(id);
    const activityChanged = agentActivities.delete(id);
    const presenceChanged = agentActiveSessions.delete(id);
    if (activityChanged || presenceChanged) notifyAgentActivity();
    agentSessionKinds.delete(id);
    forgetSessionUrls(id);
  }
  notifyConnectionStatus();
  if (isDemo || !ids.length) return Promise.resolve(true);
  return fetch(`${apiUrl()}/api/forget`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids, paneIds: [paneId] }),
  }).then((response) => response.ok).catch(() => false);
}
