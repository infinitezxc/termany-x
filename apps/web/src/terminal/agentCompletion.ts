import type { AgentActivity } from "./agentActivityController";

/** A snapshot can restore a finished pane, but only an observed turn can notify. */
export function completionRead(
  previous: Pick<AgentActivity, "taskEpoch" | "status" | "read"> | undefined,
  taskEpoch: number,
  serverRead = false,
): boolean {
  if (serverRead || previous?.taskEpoch !== taskEpoch) return true;
  if (previous.status === "working") return false;
  // Repeated snapshots preserve the current window's unread indicator.
  return previous.status !== "done" || previous.read !== false;
}
