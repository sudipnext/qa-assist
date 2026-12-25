// The team's say on findings: priority and severity (`qagaze triage`), taking a decision back
// (`qagaze decisions --remove`), and a ledger that older runs can't rewrite. No browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { formatBug, parseBug } from "../src/knowledge.mjs";
import { CLI, finding, judge, makeRepo, makeRun } from "./helpers.mjs";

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
  judge(two.runDir, { fixed: [bugs()["Totals are wrong"].id] });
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
  const md = path.join(runDir, "report.md");
  writeFileSync(md, "# QA: demo\n");
  assert.equal(qa("report", runDir).code, 0);
  assert.match(readFileSync(md, "utf8"), /- \*\*\[New\]\*\* Banner slides in/);
  assert.equal(qa("decide", `${id}:F1`, "--kind", "false-positive", "--reason", "By design").code, 0);
  assert.equal(qa("report", runDir).code, 0);
  assert.match(readFileSync(md, "utf8"), /- \*\*\[Accepted\]\*\* Banner slides in/, "a decision covers it: not listed as new");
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

test("a decision made on an older run and taken back leaves the bug as it was", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const flows = { login: "passed" };
  const [cut, flicker] = [finding("F1", "minor", "Button is cut off"), finding("F2", "minor", "Banner flickers", { category: "flaky" })];
  const one = makeRun(qaDir, 1, { flows, findings: [cut, flicker] });
  assert.equal(qa("report", one.runDir).code, 0);
  const two = makeRun(qaDir, 2, { flows });
  judge(two.runDir, { fixed: [bugs()["Button is cut off"].id] });
  assert.equal(qa("report", two.runDir).code, 0);
  const before = bugs();
  assert.deepEqual([before["Button is cut off"].status, before["Banner flickers"].status], ["fixed", "flaky"]);

  const decide = (id, kind = "intended", ...more) => qa("decide", `${one.id}:${id}`, "--kind", kind, "--reason", "x", ...more).out;
  assert.match(decide("F1"), /bug [0-9a-f]{12} is fixed: the decision counts if it comes back/);
  assert.match(decide("F2"), /bug [0-9a-f]{12}: flaky → wontfix/);
  assert.equal(qa("report", one.runDir).code, 0); // as the dashboard does after each of these
  assert.deepEqual([bugs()["Button is cut off"].status, bugs()["Banner flickers"].status], ["fixed", "wontfix"]);
  for (const id of ["button-is-cut-off", "banner-flickers"]) assert.equal(qa("decisions", "--remove", id).code, 0);
  assert.equal(qa("report", one.runDir).code, 0);
  assert.deepEqual(bugs(), before);

  // One that's only for now (or over already) doesn't close the bug, also when it replaces one that did.
  decide("F2");
  assert.match(decide("F2", "accept-until", "--expires", "2999-01-01"), /updated decision [^\n]*\n[^\n]*wontfix → flaky/);
  assert.doesNotMatch(decide("F2", "ignore", "--expires", "2001-01-01"), /→ wontfix/);
});

test("a bug moved to knowledge/archive can still be decided on and triaged", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const one = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "minor", "Button is cut off")] });
  assert.equal(qa("report", one.runDir).code, 0);
  const { id } = bugs()["Button is cut off"];
  const two = makeRun(qaDir, 2, { flows: { login: "passed" } });
  judge(two.runDir, { fixed: [id] });
  assert.equal(qa("report", two.runDir).code, 0);
  const archived = path.join(qaDir, "knowledge", "archive", `${id}.md`);
  mkdirSync(path.dirname(archived), { recursive: true });
  renameSync(path.join(qaDir, "knowledge", "bugs", `${id}.md`), archived);

  const r = qa("decide", id, "--kind", "intended", "--reason", "By design");
  assert.match(r.out, /recorded decision button-is-cut-off \(intended\)/, "named after the bug's title");
  assert.doesNotMatch(r.out, /no bug/);
  assert.equal(qa("triage", id, "--priority", "p1").code, 0);
  assert.deepEqual([parseBug(readFileSync(archived, "utf8")).meta.priority, bugs()], ["p1", {}]);
});

test("commands that change knowledge/ at the same moment don't undo each other", async () => {
  const { qaDir, qa, bugs } = makeRepo();
  const flows = { login: "passed" };
  const findings = [finding("F1", "major", "Totals are wrong"), finding("F2", "minor", "Typo"), finding("F3", "minor", "Banner slides in")];
  const one = makeRun(qaDir, 1, { flows, findings });
  assert.equal(qa("report", one.runDir).code, 0);
  assert.equal(qa("decide", `${one.id}:F3`, "--kind", "ignore", "--reason", "x").code, 0);
  const two = makeRun(qaDir, 2, { flows, findings });
  const id = (title) => bugs()[title].id;

  // Another command is at work: these wait for it, and see what it wrote.
  const lock = path.join(qaDir, "knowledge", ".lock");
  mkdirSync(lock);
  let ended = 0;
  const all = [["report", two.runDir], ["triage", id("Totals are wrong"), "--priority", "p0"], ["triage", id("Totals are wrong"), "--severity", "minor"], ["decide", id("Typo"), "--kind", "ignore", "--reason", "x"], ["decisions", "--remove", "banner-slides-in"], ["knowledge", "--check", "--apply"]].map(
    (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], { cwd: path.dirname(qaDir), stdio: ["ignore", "ignore", "inherit"] });
        child.on("close", (code) => resolve([args[0], code, ended++]));
      }),
  );
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(ended, 0, "none went ahead");
  const file = path.join(qaDir, "knowledge", "bugs", `${id("Totals are wrong")}.md`);
  const { meta, body } = parseBug(readFileSync(file, "utf8"));
  writeFileSync(file, formatBug({ ...meta, triageNote: "seen by the CEO" }, body));
  utimesSync(lock, new Date(0), new Date(0)); // the command that held it was killed long ago
  assert.deepEqual((await Promise.all(all)).map(([, code]) => code), [0, 0, 0, 0, 0, 0]);

  const totals = bugs()["Totals are wrong"];
  assert.deepEqual([totals.seenCount, totals.priority, totals.userSeverity, totals.triageNote], [2, "p0", "minor", "seen by the CEO"]);
  assert.deepEqual([bugs().Typo.status, bugs().Typo.seenCount, bugs()["Banner slides in"].status], ["wontfix", 2, "open"]);
  assert.ok(!existsSync(lock));
});

test("a lock that a killed command left is taken over by one command at a time", async () => {
  const { qaDir } = makeRepo();
  const lock = path.join(qaDir, "knowledge", ".lock");
  const count = path.join(qaDir, "count");
  const WORKERS = 8;
  const ROUNDS = 15;
  // Every worker adds 1 in every round, and all start at the same moment on a lock that looks old.
  const gate = new Int32Array(new SharedArrayBuffer(8)); // [the round, how many are done with it]
  const code = `
    const { workerData: { gate, qaDir, count, ROUNDS } } = require("node:worker_threads");
    const { readFileSync, writeFileSync } = require("node:fs");
    import(${JSON.stringify(new URL("../src/knowledge.mjs", import.meta.url).href)}).then(({ withLedger }) => {
      for (let round = 1; round <= ROUNDS; round++) {
        while (Atomics.load(gate, 0) < round) Atomics.wait(gate, 0, round - 1);
        withLedger(qaDir, () => {
          const n = Number(readFileSync(count, "utf8"));
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
          writeFileSync(count, String(n + 1));
        });
        Atomics.add(gate, 1, 1);
      }
    });`;
  writeFileSync(count, "0");
  const workers = Array.from({ length: WORKERS }, () => new Worker(code, { eval: true, workerData: { gate, qaDir, count, ROUNDS } }));
  const failed = new Promise((_, reject) => workers.forEach((w) => w.on("error", reject)));
  for (let round = 1; round <= ROUNDS; round++) {
    mkdirSync(lock, { recursive: true });
    utimesSync(lock, new Date(0), new Date(0));
    Atomics.store(gate, 0, round);
    Atomics.notify(gate, 0);
    while (Atomics.load(gate, 1) < WORKERS * round) await Promise.race([new Promise((r) => setTimeout(r, 5)), failed]);
  }
  await Promise.all(workers.map((w) => w.terminate()));
  assert.equal(readFileSync(count, "utf8"), String(WORKERS * ROUNDS), "no update was lost");
  assert.deepEqual(readdirSync(path.join(qaDir, "knowledge")).filter((f) => f.startsWith(".lock")), []);
});

test("triage and decide write the user's own date", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const one = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "minor", "Typo")] });
  assert.equal(qa("report", one.runDir).code, 0);
  const { TZ } = process.env;
  try {
    // 12 hours behind UTC or ahead of it: one of the two always has another date.
    for (const zone of ["XXX+12", "XXX-12"]) {
      process.env.TZ = zone;
      assert.equal(qa("triage", `${one.id}:F1`, "--priority", "p1").code, 0);
      assert.equal(qa("decide", `${one.id}:F1`, "--kind", "accept-until", "--expires", "2999-01-01", "--reason", "x").code, 0);
      const { date } = JSON.parse(qa("decisions", "--json").stdout)[0];
      assert.equal(bugs().Typo.triagedAt, date, zone);
    }
  } finally {
    if (TZ === undefined) delete process.env.TZ;
    else process.env.TZ = TZ;
  }
});

test("files saved with a byte order mark are read: judgments, a bug, the config", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const bom = (file) => writeFileSync(file, `\uFEFF${readFileSync(file, "utf8")}`);
  const one = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "minor", "Banner slides in")] });
  bom(path.join(one.runDir, "judgments.json"));
  bom(path.join(qaDir, "qa.config.json"));
  assert.equal(qa("report", one.runDir).code, 0);
  assert.equal(qa("flows", "--json").code, 0);
  const dir = path.join(qaDir, "knowledge", "bugs");
  const file = path.join(dir, readdirSync(dir).find((n) => n.endsWith(".md")));
  bom(file);
  const two = makeRun(qaDir, 2, { flows: { login: "passed" }, findings: [finding("F1", "minor", "Banner slides in")] });
  assert.equal(qa("report", two.runDir).code, 0);
  assert.deepEqual([bugs()["Banner slides in"].status, bugs()["Banner slides in"].seenCount], ["open", 2]);
  assert.equal(readFileSync(file, "utf8").match(/^id: /gm).length, 1, "one front matter");
});

test("report.html numbers a step once", () => {
  const { qaDir, qa } = makeRepo();
  const { runDir } = makeRun(qaDir, 1, { flows: { login: "failed" }, findings: [finding("F1", "major", "Settings is gone", { step: 2, source: "check", category: "product-bug" })] });
  const file = path.join(runDir, "results.json");
  const results = JSON.parse(readFileSync(file, "utf8"));
  results.flows[0].steps.push({ ...results.flows[0].steps[0], index: 3, name: "setup: clean up", specStep: "setup" });
  writeFileSync(file, JSON.stringify(results));
  assert.equal(qa("report", runDir).code, 0);
  const page = html(runDir);
  assert.match(page, />login › 2\. Look around/);
  assert.doesNotMatch(page, /2 2\. Look around|#2 2\./);
  assert.match(page, /#3 setup: clean up/, "a step without a spec number keeps its own");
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
