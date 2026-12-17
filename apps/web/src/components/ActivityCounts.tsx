import { ACTIVITY_INDICATORS, agentActivityTitle, type AgentActivitySummary } from "../terminal/manager";

export function ActivityCounts({ activity }: { activity: AgentActivitySummary }) {
  return (
    <>
      {ACTIVITY_INDICATORS.map((status) => {
        const count = activity[status];
        if (!count) return null;
        const label = `${agentActivityTitle({ status })} (${count})`;
        return (
          <span key={status} className="tree-count activity-count" title={label} aria-label={label}>
            <span className={`agent-dot ${status}`} />
            {count}
          </span>
        );
      })}
    </>
  );
}
