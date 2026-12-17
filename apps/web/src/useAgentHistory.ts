import { useEffect, useRef, useState } from "react";
import { apiPath } from "./api";

export interface AgentSession {
  sessionId: string;
  cwd: string | null;
  /** The first prompt; shown under the title when the agent named the conversation. */
  preview: string;
  title?: string;
  mtimeMs: number;
  totalTokens: number | null;
  contextTokens: number | null;
  gitBranch: string | null;
  /** The session's cwd no longer exists (a deleted worktree, usually). */
  cwdMissing?: true;
}

interface SessionPageState {
  sessions: AgentSession[] | null | undefined;
  nextCursor: string | null;
  remaining: number;
  error?: "history.error" | "server.stale";
}

const SESSION_PAGE_SIZE = 30;

// Older WebViews lack AbortSignal.any. A timeout should show a retry or
// fall back to all sessions, while leaving a pane should discard the result.
export function historyRequest(timeoutMs?: number) {
  const controller = new AbortController();
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs);
  let cancelled = false;
  return {
    signal: controller.signal,
    get cancelled() { return cancelled; },
    cancel() {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    },
  };
}

/** undefined waits for scope resolution; null requests the entire host. */
export function useAgentHistory(agentId: string, session: string | undefined, roots: string[] | null | undefined) {
  const [pages, setPages] = useState<Record<string, SessionPageState>>({});
  const key = roots ? `${agentId}|scoped` : agentId;
  const page = pages[key];
  const cursor = page?.nextCursor;
  const remaining = page?.remaining ?? SESSION_PAGE_SIZE;
  // Keep a single timeout across short responses, including empty chunks.
  const deadline = useRef<number | undefined>(undefined);
  useEffect(() => { deadline.current = undefined; }, [key]);

  useEffect(() => {
    if (!remaining || roots === undefined) return;
    const until = deadline.current ??= Date.now() + 15_000;
    const request = historyRequest(session ? until - Date.now() : undefined);
    const params = new URLSearchParams({ agent: agentId, limit: String(remaining) });
    if (cursor) params.set("cursor", cursor);
    if (session) {
      params.set("session", session);
      params.set("progressive", "1");
    }
    for (const root of roots ?? []) params.append("root", root);

    async function load() {
      try {
        const response = await fetch(apiPath(`/api/agent-sessions?${params}`), { signal: request.signal });
        if (!response.ok) throw new Error(String(response.status));
        const data = await response.json();
        if (request.cancelled) return;
        const nextCursor = typeof data.nextCursor === "string" ? data.nextCursor : null;
        const chunk: AgentSession[] | null = Array.isArray(data.sessions) ? data.sessions : null;
        setPages((pages) => {
          const previous = pages[key]?.sessions ?? [];
          const seen = new Set(previous.map((s) => s.sessionId));
          const additions = chunk?.filter((s) => !seen.has(s.sessionId));
          const more = session && nextCursor && nextCursor !== cursor && additions
            ? Math.max(0, remaining - additions.length) : 0;
          return { ...pages, [key]: {
            sessions: additions ? [...previous, ...additions] : null,
            nextCursor, remaining: more,
          } };
        });
      } catch (error) {
        if (request.cancelled) return;
        setPages((pages) => ({ ...pages, [key]: {
          sessions: pages[key]?.sessions, nextCursor: cursor ?? null, remaining: 0,
          error: error instanceof Error && error.message === "404" ? "server.stale" : "history.error",
        } }));
      }
    }
    void load();
    return request.cancel;
  }, [agentId, key, cursor, remaining, roots, session]);

  function loadMore() {
    if (remaining) return;
    deadline.current = undefined;
    setPages((pages) => ({ ...pages, [key]: {
      ...pages[key], remaining: SESSION_PAGE_SIZE, error: undefined,
    } }));
  }

  function removeSession(sessionId: string) {
    // Every loaded page of this agent's history, scoped or not, drops the row.
    setPages((pages) => Object.fromEntries(Object.entries(pages).map(([key, page]) => [
      key,
      key.split("|")[0] === agentId && page.sessions
        ? { ...page, sessions: page.sessions.filter((item) => item.sessionId !== sessionId) }
        : page,
    ])));
  }

  return {
    sessions: page?.sessions, error: page?.error, hasMore: !!cursor,
    loading: remaining > 0, loadMore, removeSession,
  };
}
