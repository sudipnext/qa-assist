// The team's say on findings: priority and severity (`qagaze triage`), taking a decision back
// (`qagaze decisions --remove`), and a ledger that older runs can't rewrite. No browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { finding, judge, makeRepo, makeRun } from "./helpers.mjs";

const html = (runDir) => readFileSync(path.join(runDir, "report.html"), "utf8");

test("triage: priority and severity stay with the bug across re-reports and later runs", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const findings = [finding("F1", "major", "Totals are wrong"), finding("F2", "minor", "Typo in the header"), finding("F3", "minor", "Script clicks the wrong tab", { category: "test-bug" })];
  const a = makeRun(qaDir, 1, { flows: { login: "passed" }, findings });
  assert.equal(qa("report", a.runDir).code, 0);

  let r = qa("triage", `${a.id}:F2`, "--priority", "p0", "--note", "It's the CEO's name");
  assert.equal(r.code, 0, r.out);
  assert.equal(qa("triage", `${a.id}:F1`, "--severity", "minor", "--priority", "p3").code, 0);
  assert.equal(qa("report", a.runDir).code, 0);
  const b = makeRun(qaDir, 2, { flows: { login: "passed" }, findings });
  assert.equal(qa("report", b.runDir).code, 0);
  const typo = bugs()["Typo in the header"];
  assert.deepEqual([typo.priority, typo.triageNote, typo.severity, typo.seenCount], ["p0", "It's the CEO's name", "minor", 2]);
  const totals = bugs()["Totals are wrong"];
  assert.deepEqual([totals.priority, totals.userSeverity, totals.severity], ["p3", "minor", "major"], "the agent's own severity is kept");

  // The report and `qagaze bugs` sort by it: the typo first, the totals among the rest.
  const page = html(b.runDir);
  assert.ok(page.indexOf("Fix before release") < page.indexOf("Typo in the header"));
  assert.ok(page.indexOf("Typo in the header") < page.indexOf("Polish and questions"));
  assert.ok(page.indexOf("Polish and questions") < page.lastIndexOf("Totals are wrong"));
  const list = qa("bugs").out;
  assert.ok(list.indexOf("Typo in the header") < list.indexOf("Totals are wrong"), list);
  assert.match(list, /P0/);

  // none / "" clear; bad values and findings the ledger doesn't keep are refused.
  assert.equal(qa("triage", `${b.id}:F2`, "--priority", "none", "--note", "").code, 0);
  assert.equal(bugs()["Typo in the header"].priority, undefined);
  assert.equal(bugs()["Typo in the header"].triageNote, undefined);
  assert.equal(qa("triage", `${b.id}:F2`, "--priority", "urgent").code, 2);
  assert.equal(qa("triage", `${b.id}:F2`).code, 2);
  r = qa("triage", `${b.id}:F3`, "--priority", "p1");
  assert.equal(r.code, 2);
  assert.match(r.out, /test-bug/);
});

test("triage: the verdict may follow the agent's severity or the person's", () => {
  const { qaDir, qa } = makeRepo();
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "blocker", "The help page is slow")], verdict: "fail" });
  assert.equal(qa("report", runDir).code, 0);
  judge(runDir, { verdict: "pass-with-issues" });
  assert.equal(qa("report", runDir).code, 2, "a blocker can't pass");

  judge(runDir, { verdict: "fail" });
  assert.equal(qa("triage", `${id}:F1`, "--severity", "minor").code, 0);
  let r = qa("report", runDir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /a person lowered the blocker/);
  judge(runDir, { verdict: "pass-with-issues" });
  r = qa("report", runDir);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /a person/);
});

test("ledger: reporting an older run again doesn't undo what later runs found", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const gone = finding("F1", "major", "Totals are wrong");
  const one = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [gone] });
  assert.equal(qa("report", one.runDir).code, 0);
  const two = makeRun(qaDir, 2, { flows: { login: "passed" } });
  assert.equal(qa("report", two.runDir).code, 0);
  assert.equal(bugs()["Totals are wrong"].status, "fixed");

  assert.equal(qa("report", one.runDir).code, 0);
  assert.deepEqual([bugs()["Totals are wrong"].status, bugs()["Totals are wrong"].seenCount], ["fixed", 1], "the old run doesn't reopen it");
  const three = makeRun(qaDir, 3, { flows: { login: "passed" }, findings: [gone] });
  assert.equal(qa("report", three.runDir).code, 0);
  assert.equal(bugs()["Totals are wrong"].status, "regressed");
  assert.equal(qa("report", two.runDir).code, 0);
  assert.deepEqual([bugs()["Totals are wrong"].status, bugs()["Totals are wrong"].seenCount], ["regressed", 2], "nor does it fix it again");
});

test("decisions --remove takes a ruling back and reopens the bug", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "minor", "Banner slides in")] });
  assert.equal(qa("report", runDir).code, 0);
  assert.equal(qa("decide", `${id}:F1`, "--kind", "false-positive", "--reason", "By design").code, 0);
  assert.equal(qa("report", runDir).code, 0);
  assert.equal(bugs()["Banner slides in"].status, "wontfix");
  const dir = path.join(qaDir, "knowledge", "decisions");
  const files = () => readdirSync(dir).filter((n) => n.endsWith(".md"));
  const [file] = files();
  assert.equal(qa("decisions", "--remove", "nope").code, 2);
  assert.equal(qa("decisions", "--remove", "../bugs/x").code, 2);
  const r = qa("decisions", "--remove", path.basename(file, ".md"));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(files(), []);
  assert.equal(bugs()["Banner slides in"].status, "open");
  assert.equal(qa("report", runDir).code, 0);
  assert.match(html(runDir), /Polish and questions/);
});

test("a run where every flow was skipped can't be judged a pass", () => {
  const { qaDir, qa } = makeRepo();
  const { runDir } = makeRun(qaDir, 1, { flows: { login: "skipped" }, verdict: "pass" });
  const r = qa("report", runDir);
  assert.equal(r.code, 2);
  assert.match(r.out, /nothing was tested|every flow was skipped/i);
  judge(runDir, { verdict: "inconclusive" });
  assert.equal(qa("report", runDir).code, 0);
  assert.match(html(runDir), /Nothing was tested/);
});
