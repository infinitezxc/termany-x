import { screenSignature } from "./agentActivityPrompt";
import { AgentIdleWatcher, type AgentScreenTransition, type AgentScreenView } from "./agentIdleWatcher";

export type AgentActivityStatus = "working" | "done" | "error";

export interface AgentActivity {
  status: AgentActivityStatus;
  read?: boolean;
  agent?: string;
  updatedAt: number;
  taskEpoch: number;
}

interface Report {
  taskEpoch: number;
  status: AgentActivityStatus;
  agentActive: boolean;
  sawBusy?: boolean;
}

interface ActivityHost {
  current(): AgentActivity | undefined;
  screen(): AgentScreenView;
  optimisticWorking(activity: AgentActivity): void;
  rollback(activity: AgentActivity): void;
  report(report: Report, signal: AbortSignal): Promise<{ accepted?: boolean }>;
  apply(payload: unknown): void;
}

/** The lifetime of a turn can be shorter than the lifetime of its terminal. */
class Turn {
  readonly watcher = new AgentIdleWatcher();
  readonly requests = new AbortController();
  startSignature?: string;
  reporting = false;
  resuming = false;
  retractable = false;
  inactive = false;

  constructor(readonly epoch: number) {}
}

/** One controller per terminal. The shared server snapshot remains authoritative. */
export class AgentActivityController {
  private turn?: Turn;
  private timer?: { handle: ReturnType<typeof setTimeout>; deadline: number };
  private disposed = false;
  private restoring = false;

  constructor(private readonly host: ActivityHost) {}

  cancelTimer() {
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = undefined;
  }

  reset() {
    this.cancelTimer();
    this.turn?.requests.abort();
    this.turn = undefined;
  }

  dispose() {
    this.disposed = true;
    this.reset();
  }

  beginRestore() {
    this.restoring = true;
    this.cancelTimer();
    this.turn?.watcher.cancelPending();
  }

  endRestore(hasQueuedOutput: boolean) {
    this.restoring = false;
    // Without a live write the restored screen is the only idle observation.
    if (!hasQueuedOutput) this.observe();
  }

  /** The composer still looks idle until the agent responds to the submit. */
  submitted(epoch: number) {
    if (this.disposed) return;
    this.reset();
    const view = this.host.screen();
    const turn = this.turn = new Turn(epoch);
    turn.watcher.reset(view.isAlternate);
    turn.startSignature = screenSignature(view.visible, view.cursorLine);
  }

  observe() {
    if (this.disposed || this.restoring) return;
    const activity = this.host.current();
    if (!activity) return this.reset();
    if (this.turn?.epoch !== activity.taskEpoch) {
      this.reset();
      this.turn = new Turn(activity.taskEpoch);
    }
    const turn = this.turn;
    const view = this.host.screen();
    const watcher = turn.watcher;
    watcher.update(view, Date.now(), turn.epoch);

    // Only this screen's own premature completion may be retracted.
    if (activity.status === "done" && turn.retractable && !turn.inactive && watcher.busyVisible) {
      this.cancelTimer();
      void this.resume(turn, activity);
      return;
    }

    const deadline = watcher.deadline;
    if (deadline === null || !this.canReport(turn, activity, watcher.pending) ||
        (activity.status === "working" && turn.startSignature !== undefined &&
          turn.startSignature === screenSignature(view.visible, view.cursorLine))) {
      return this.cancelTimer();
    }
    if (turn.reporting || this.timer?.deadline === deadline) return;
    this.cancelTimer();
    const handle = setTimeout(() => {
      this.timer = undefined;
      void this.settle(turn);
    }, Math.max(0, deadline - Date.now()));
    this.timer = { handle, deadline };
  }

  private canReport(turn: Turn, activity: AgentActivity, next: AgentScreenTransition | null): next is AgentScreenTransition {
    if (!next || activity.taskEpoch !== turn.epoch) return false;
    // Returning to a shell clears a settled badge. A question can replace
    // done, but an idle composer cannot clear a question.
    if (activity.status === "working") return true;
    if (next.status === "error") return activity.status === "done";
    return !next.agentActive && !turn.inactive;
  }

  private async settle(turn: Turn) {
    const current = this.host.current();
    const next = turn.watcher.pending;
    if (this.turn !== turn || !current || !this.canReport(turn, current, next)) return;
    if (next.status === "done" && next.agentActive) turn.retractable = true;
    turn.reporting = true;
    try {
      const payload = await this.host.report({
        ...next, taskEpoch: turn.epoch, sawBusy: turn.watcher.sawBusy(turn.epoch),
      }, turn.requests.signal);
      if (this.turn !== turn) return;
      if (next.status === "done" && !next.agentActive) turn.inactive = true;
      this.host.apply(payload);
    } catch {
      // A later terminal write or server snapshot can retry.
    } finally {
      turn.reporting = false;
    }
  }

  private async resume(turn: Turn, previous: AgentActivity) {
    if (turn.resuming) return;
    turn.resuming = true;
    turn.retractable = false;
    this.host.optimisticWorking(previous);
    let accepted = false;
    try {
      const payload = await this.host.report({
        taskEpoch: turn.epoch, status: "working", agentActive: true,
      }, turn.requests.signal);
      if (this.turn !== turn) return;
      accepted = payload.accepted !== false;
      this.host.apply(payload);
    } catch {
      // A lost request can be retried. An explicit refusal is final.
      turn.retractable = true;
    } finally {
      turn.resuming = false;
      const latest = this.host.current();
      if (!accepted && this.turn === turn && latest?.taskEpoch === turn.epoch && latest.status === "working") {
        this.host.rollback(previous);
      }
    }
  }
}
