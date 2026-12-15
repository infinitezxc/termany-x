import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { fileReloadChange } from "./fileReload";

test("appending to a log keeps the reader's position in the unchanged prefix", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const log = ("log entry" + newline).repeat(5000);
    const state = EditorState.create({ doc: log });
    const anchor = state.doc.line(2500).from;
    const change = fileReloadChange(state.doc.toString(), log + "more" + newline);
    assert.ok(change);
    assert.deepEqual(change, { from: state.doc.length, to: state.doc.length, insert: "more\n" });
    assert.equal(state.changes(change).mapPos(anchor, -1), anchor);
  }
});

test("reload skips equivalent line endings and preserves an unchanged suffix", () => {
  assert.equal(fileReloadChange("a\nb\nc\n", "a\r\nb\rc\n"), null);
  assert.deepEqual(fileReloadChange("a\nb\nc\n", "a\r\nnew\r\nc\r\n"), {
    from: 2, to: 3, insert: "new",
  });
});
