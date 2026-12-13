import assert from "node:assert/strict";
import test from "node:test";
import { ptyWarning } from "./ptyPressure.js";

test("warn at 80% of the macOS PTY limit, counting shared devices once", () => {
  const listing = "p42\nf1\nr0xf000001\nf2\nr0xf000002\np43\nf1\nr0xf000001\nf2\nr0xf000003\n";
  assert.equal(ptyWarning(5, listing), undefined);
  assert.match(ptyWarning(5, listing + "f3\nr0xf00000a\n")!, /4\/5/);
  assert.equal(ptyWarning(NaN, listing), undefined);
});
