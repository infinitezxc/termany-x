import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  agentConfirmationPromptVisible,
  agentInputPromptVisible,
} from "../src/terminal/agentActivityPrompt.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

test("activity state is generation-safe and synchronized from the server", () => {
  const manager = source("../src/terminal/manager.ts");

  const controller = source("../src/terminal/agentActivityController.ts");
  assert.match(controller, /taskEpoch: number/);
  assert.match(manager, /\/api\/activity\/events/);
  assert.match(manager, /\/api\/activity\/register/);
  assert.match(manager, /\/api\/activity\/report/);
  assert.match(manager, /new AgentActivityController/);
  assert.doesNotMatch(manager, /WORKING_ACTIVITY_STALE_MS/);
});

test("page and tab indicators expose separate counts for read and unread completions", () => {
  const manager = source("../src/terminal/manager.ts");
  const sidebar = source("../src/components/TreeSidebar.tsx");
  const tabs = source("../src/components/HTabBar.tsx");

  assert.match(manager, /export function agentActivitySummary/);
  assert.match(manager, /export function acknowledgeAgentActivities/);
  assert.match(manager, /export function hasActiveAgentSession/);
  assert.match(manager, /\["working", "done", "read", "error"\]/);
  for (const view of [sidebar, tabs]) {
    assert.match(view, /<ActivityCounts activity=\{activity\}/);
    assert.doesNotMatch(view, /acknowledgeAgentActivities/);
  }
  assert.match(sidebar, /hasActiveAgentSession\(leafIds\)/);
  assert.match(sidebar, /const leafIds = ownLeafIds\(node\)/);
  assert.match(sidebar, /agentActivitySummary\(leafIds\)/);
  assert.match(tabs, /agentActivitySummary\(ids\)/);
});

test("page navigation clears every tab once without clearing nested pages", () => {
  const app = source("../src/App.tsx");
  const manager = source("../src/terminal/manager.ts");
  assert.match(app, /const pageId = useStore\(activePageId\)/);
  assert.match(app, /acknowledgeAgentActivities\(ownLeafIds\(page\)\);\s*\}, \[pageId\]\)/);
  assert.match(manager, /export function ownLeafIds/);
  assert.match(manager, /pane\.children\.flatMap\(paneLeafIds\)/);
});

test("individual pane headers retain their own traffic light", () => {
  const panes = source("../src/components/SplitView.tsx");

  assert.match(panes, /paneAgentActivity\(leaf\.id\)/);
  assert.match(panes, /className=\{`agent-dot \$\{indicator\}`\}/);
  assert.match(panes, /!document\.hidden && document\.hasFocus/);
  assert.match(panes, /acknowledgeAgentActivities\(\[leaf\.id\]\)/);
});

test("recognizes idle input and interactive confirmation screens", () => {
  const idle = [
    "╭──────────────────────────╮",
    "│ ›                        │",
    "╰──────────────────────────╯",
    "? for shortcuts",
  ].join("\n");
  const confirmation = [
    "Do you want to allow this command?",
    "› 1. Yes, allow",
    "  2. No, cancel",
    "Enter to confirm",
  ].join("\n");

  assert.equal(agentInputPromptVisible(idle), true);
  assert.equal(agentConfirmationPromptVisible(confirmation), true);
  assert.equal(
    agentConfirmationPromptVisible("The documentation says yes or no."),
    false,
  );
  assert.equal(
    agentConfirmationPromptVisible("", "Continue deployment? [y/n]"),
    true,
  );
});
