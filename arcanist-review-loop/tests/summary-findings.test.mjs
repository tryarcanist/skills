import assert from "node:assert/strict";
import { test } from "node:test";

import { findingsFrom } from "../scripts/arcanist-review.mjs";

const SHA = "20eaf4b29d21daee9d4f3b5310076ed6f435350b";
const summary = (entries) =>
  [
    "<!-- arcanist-review-qa:v1 owner=o repo=r pr=1 head=" + SHA + " verdict=issues_found -->",
    "## Hold off on merging",
    "",
    "### PR summary",
    "",
    "Text.",
    "",
    "### Blocking findings",
    "",
    ...entries.flatMap(([title, path, line, text], index) => [
      `**${index + 1}. ${title}** ([link](https://github.com/o/r/blob/${SHA}/${path}#L${line}))`,
      "",
      text,
      "",
      "<details>",
      "<summary>Blast radius</summary>",
      "",
      "1. Someone is hurt.",
      "</details>",
      "",
    ]),
    "<details>",
    "<summary><b>Flow diagram</b></summary>",
    "</details>",
  ].join("\n");

const thread = (title, overrides = {}) => ({
  file: "src/a.ts",
  line: 10,
  title,
  body: `**${title}**\n\nBody.`,
  threadId: `T_${title.length}`,
  resolved: false,
  ...overrides,
});

test("a summary finding with no inline thread is returned with threadId null", () => {
  const body = summary([["A split vote hides a blocker", "apps/x/reach check.ts", 184, "The rule grants `p1` too late."]]);
  assert.deepEqual(findingsFrom([], body), [
    {
      file: "apps/x/reach check.ts",
      line: 184,
      title: "A split vote hides a blocker",
      body: "**A split vote hides a blocker**\n\nThe rule grants `p1` too late.",
      threadId: null,
    },
  ]);
});

test("a summary finding that has an inline thread is returned once, from the thread", () => {
  const body = summary([
    ["Pinned inline", "src/a.ts", 10, "Inline text."],
    ["Off the diff", "src/b.ts", 99, "Summary text."],
  ]);
  const found = findingsFrom([thread("Pinned inline")], body);
  assert.deepEqual(
    found.map((finding) => [finding.title, finding.threadId]),
    [
      ["Pinned inline", "T_13"],
      ["Off the diff", null],
    ],
  );
  assert.equal("resolved" in found[0], false);
});

test("a finding whose inline thread is resolved does not come back from the summary", () => {
  const body = summary([["Already answered", "src/a.ts", 10, "Text."]]);
  assert.deepEqual(findingsFrom([thread("Already answered", { resolved: true })], body), []);
});

test("a summary with no findings adds nothing", () => {
  assert.deepEqual(findingsFrom([thread("Only thread")], "## Ready to merge\n\nNo findings."), [
    { file: "src/a.ts", line: 10, title: "Only thread", body: "**Only thread**\n\nBody.", threadId: "T_11" },
  ]);
  assert.deepEqual(findingsFrom([], undefined), []);
});
