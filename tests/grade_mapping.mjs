#!/usr/bin/env node
/**
 * P0-5: the default Next path must never opt into the +50 easy bonus.
 * Pure mapping test; no browser, build, or Rust needed.
 */
import assert from "node:assert/strict";
import {
  DEFAULT_PASS_GRADE,
  EASY_PASS_GRADE,
  passShortcutAction,
} from "../apps/desktop/src/features/editor/passGrades.ts";

assert.equal(DEFAULT_PASS_GRADE, "hard", "Next / Ctrl+Enter must be an ordinary hard pass");
assert.equal(EASY_PASS_GRADE, "easy", "only the explicit easy action submits easy");
assert.notEqual(DEFAULT_PASS_GRADE, EASY_PASS_GRADE);

assert.equal(passShortcutAction("1"), "next", "Alt+1 follows the default Next action");
assert.equal(passShortcutAction("2"), "easy", "Alt+2 follows the explicit easy action");
assert.equal(passShortcutAction("3"), "compare", "Alt+3 remains Compare");
assert.equal(passShortcutAction("4"), null);

console.log("Grade mapping: PASS (default Next=hard/no bonus, explicit easy=+50, Alt+1/2/3)");
