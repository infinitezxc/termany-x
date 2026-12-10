import assert from "node:assert/strict";
import test from "node:test";
import { EditorState, StateEffect } from "@codemirror/state";
import { emptyFileTreeState, moveCachedFile, putDraft, stateCache, takeDraft } from "./fileTreeCache";
import { moveViewerFile, saveViewerFile } from "./viewerFileOperations";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

test("saves queued on either side of a move write to the correct paths in order", async () => {
  const calls: string[] = [];
  const save = gate(), move = gate();
  const firstSave = saveViewerFile("pane", "/a", async (path) => {
    calls.push("first save " + path);
    await save.wait;
  });
  const moving = moveViewerFile("pane", "/a", "/dir", async (path) => {
    calls.push("move " + path);
    await move.wait;
  }, () => {});
  const nextSave = saveViewerFile("pane", "/a", async (path) => { calls.push("next save " + path); });
  await Promise.resolve();
  assert.deepEqual(calls, ["first save /a"]);
  save.release();
  await firstSave;
  await Promise.resolve();
  assert.deepEqual(calls, ["first save /a", "move /a"]);
  move.release();
  await moving;
  assert.equal(await nextSave, "/dir/a");
  assert.deepEqual(calls, ["first save /a", "move /a", "next save /dir/a"]);
  assert.equal(await saveViewerFile("pane", "/a", async () => {}), "/a");
});

test("a refused move leaves a queued save at its original path", async () => {
  const moving = moveViewerFile("pane", "/a", "/dir", async () => { throw Error("already exists"); },
    () => assert.fail("refused move must not update the viewer"));
  const saved = saveViewerFile("pane", "/a", async () => {});
  await assert.rejects(moving, /already exists/);
  assert.equal(await saved, "/a");
});

test("a move finishing after unmount retargets the cached active tab and its editor snapshot", async () => {
  const viewer = "unmounted", source = "/a", destination = "/dir/a";
  const response = gate();
  const moving = moveViewerFile(viewer, source, "/dir", () => response.wait,
    (from, to) => moveCachedFile(viewer, from, to));
  // The viewer leaves while SSH is still working. Its unmount cleanup keeps
  // the dirty tab and the editor snapshot in their respective stores.
  const tab = { tabId: 7, path: source, status: "text" as const, content: "original" };
  const snapshot = { state: EditorState.create({ doc: "unsaved edits" }), scroll: StateEffect.define<unknown>().of(0) };
  stateCache.set(viewer, { ...emptyFileTreeState(), tabs: [tab], activePath: source });
  putDraft(viewer, source, snapshot);
  response.release();
  await moving;
  const restored = stateCache.get(viewer)!;
  assert.equal(restored.activePath, destination);
  assert.deepEqual(restored.tabs, [{ ...tab, path: destination }]);
  assert.equal(takeDraft(viewer, restored.tabs[0].path), snapshot);
  assert.equal(takeDraft(viewer, source), undefined);
  stateCache.delete(viewer);
});
