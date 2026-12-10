import type { EditorSnapshot } from "./components/CodeEditor";

export interface FsEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

/** A directory's fetched children, keyed by its own absolute path. */
export interface DirState {
  status: "loading" | "loaded" | "error";
  entries?: FsEntry[];
  error?: string;
}

export interface Selected {
  /** Stable while the open file moves, so its editor stays mounted. */
  tabId: number;
  path: string;
  status: "loading" | "text" | "binary" | "error";
  content?: string;
  truncated?: boolean;
  error?: string;
  /** Modified time as of the read — local files only; how a change on disk is spotted. */
  mtimeMs?: number;
  /** When this copy was read; a new value pushes it into the open editor. */
  loadedAt?: number;
}

interface FileTreeState {
  root: string | null;
  rootError: string | null;
  dirs: Record<string, DirState>;
  expanded: Set<string>;
  collapsedFrom: Set<string> | null;
  /** Open files, in tab order. */
  tabs: Selected[];
  activePath: string | null;
  /** Last cwd resolved from the session — see `lastKnownCwd` below. */
  lastCwd: string | null;
}

export function emptyFileTreeState(): FileTreeState {
  return { root: null, rootError: null, dirs: {}, expanded: new Set(), collapsedFrom: null, tabs: [], activePath: null, lastCwd: null };
}

/**
 * Maximizing a not-yet-split pane (Wave-style magnify, from the pane header)
 * makes SplitView swap which component sits at that tree slot (a bare
 * `<PaneSlot solo>` instead of `<SplitTree>`'s), which forces React to
 * unmount and remount everything under it — including this component.
 * Ordinary useState would lose the tree/preview right when they'd just been
 * set. Stash it here instead, keyed by session id (the same trick the
 * terminal session registry uses for the same reason), so a remount just
 * re-hydrates instead of starting over.
 *
 * An entry existing is also how a remount is told apart from a fresh entry
 * into files view: the pane drops its own entry on the way out to the
 * terminal (see the unmount effect), so a cached root means "carry on where
 * we left off" and no entry means "resolve the root from the live cwd".
 */
export const stateCache = new Map<string, FileTreeState>();

/**
 * Unsaved editors whose editor has gone away, by stateCache key and then
 * file path — see FilePreview. Kept apart from stateCache because leaving
 * files view forgets that one, and must not forget unsaved edits with it.
 */
export const drafts = new Map<string, Map<string, EditorSnapshot>>();

export function putDraft(key: string, path: string, snapshot: EditorSnapshot) {
  let byPath = drafts.get(key);
  if (!byPath) drafts.set(key, (byPath = new Map()));
  byPath.set(path, snapshot);
}

/** Remove and return the draft for `path`, if any. */
export function takeDraft(key: string, path: string): EditorSnapshot | undefined {
  const byPath = drafts.get(key);
  const snapshot = byPath?.get(path);
  byPath?.delete(path);
  if (byPath && !byPath.size) drafts.delete(key);
  return snapshot;
}

export function movedTabs(tabs: Selected[], source: string, destination: string): Selected[] {
  return tabs.map((tab) => tab.path === source ? { ...tab, path: destination } : tab);
}

/** Retarget the tab and its dormant editor together, even with no mounted viewer. */
export function moveCachedFile(key: string, source: string, destination: string) {
  const cached = stateCache.get(key);
  if (cached) stateCache.set(key, {
    ...cached, tabs: movedTabs(cached.tabs, source, destination),
    activePath: cached.activePath === source ? destination : cached.activePath,
  });
  const draft = takeDraft(key, source);
  if (draft) putDraft(key, destination, draft);
}
