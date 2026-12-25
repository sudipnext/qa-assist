// What a run is compared with and what its gate says, the judgments `qagaze report` accepts, and its
// --draft. Hand-made runs, no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRunOutputs, findPreviousRun } from "../src/collect.mjs";
import { defaultBudgets } from "../src/budgets.mjs";
import { stepLine } from "../src/live.mjs";
import { recentResults } from "../src/recall.mjs";
import { buildReport } from "../src/report.mjs";
import { newestRuns } from "../src/util.mjs";
import { finding, judge, makeRepo, makeRun } from "./helpers.mjs";

const read = (dir, name) => readFileSync(path.join(dir, name), "utf8");
const draftOf = (runDir) => JSON.parse(read(runDir, "judgments.json"));

/** A flow as the harness hands it over. steps: names, a failed one as { name, status: "failed" }; [] = skipped. */
const flow = (id, ...steps) => {
  const events = steps.map((s, i) => ({ type: "step", index: i + 1, status: "passed", ms: 100, console: [], failedRequests: [], ...(typeof s === "string" ? { name: s } : { error: s.status && "it broke", ...s }) }));
  return { id, title: `${id} works`, scriptState: "ok", status: !steps.length ? "skipped" : events.some((e) => e.status === "failed") ? "failed" : "passed", error: steps.length ? undefined : "skipped", ms: 100, events };
};
const bad = (name) => ({ name, status: "failed" });

/** Runs recorded one after another in one reports folder, as `qagaze run` and `qagaze crawl` do. */
function recorder() {
  const qaDir = path.join(mkdtempSync(path.join(os.tmpdir(), "qagaze-report-")), "qagaze");
  let n = 0;
  return (flows, { run = {}, ...rest } = {}) => {
    const id = `20261220-1100${String(++n).padStart(2, "0")}-abc1234`;
    const runDir = path.join(qaDir, "reports", "runs", id);
    mkdirSync(runDir, { recursive: true });
    const r = { id, startedAt: new Date().toISOString(), durationMs: 100, repo: "demo", sha: "abc1234", baseUrl: "http://localhost:3000", env: {}, flags: {}, reuse: false, frozen: true, ...run };
    r.timing = { totalMs: 100, flows: flows.map((f) => ({ id: f.id, status: f.status, ms: f.ms })) };
    r.previousRun = findPreviousRun(qaDir, r);
    const out = buildRunOutputs({ runDir, run: r, flows, notRun: [], ...rest });
    return { id, runDir, diff: out.diff, gate: out.gate, results: out, summary: read(runDir, "summary.md"), review: read(runDir, "review.md"), html: read(runDir, "report.html") };
  };
}

test("compared with: the last run like this one, not simply the last run", () => {
  const record = recorder();
  const shop = () => flow("shop", "1. Open", bad("2. Pay"));
  const first = record([shop(), flow("help", "1. Open")]);
  assert.equal(first.diff, null);
  assert.match(first.html, /no earlier run to compare with/);

  // None of these says how the shop flow did in a QA run like the next one.
  record([flow("crawl", bad("1. /pay"))], { run: { kind: "crawl", frozen: null } });
  record([flow("shop", "1. Open", "2. Pay")], { run: { flags: { only: ["shop"] } } }); // building one flow
  record([flow("shop", "1. Open", "2. Pay")], { run: { reuse: true } });
  record([flow("shop", "1. Open", "2. Pay")], { run: { frozen: false } });
  record([flow("shop", "1. Open", "2. Pay")], { run: { env: { SHOP_USER: "problem_user" } } });
  record([flow("shop", "1. Open", "2. Pay")], { run: { baseUrl: "https://staging.example.com" } });
  record([flow("shop", "1. Open", "2. Pay")], { appFailed: true, run: { appError: "restart" } });
  mkdirSync(path.join(first.runDir, "..", "20261220-110050-interrupted"));

  const again = record([shop(), flow("help", "1. Open", bad("2. Ask"))]);
  assert.equal(again.diff.previousRun, first.id);
  assert.deepEqual([again.diff.stillFailing, again.diff.newFailures], [["shop#2 2. Pay"], ["help#2 2. Ask"]]);
  // The other user's run is the one to compare that user's next run with.
  assert.deepEqual(record([shop()], { run: { env: { SHOP_USER: "problem_user" } } }).diff.newFailures, ["shop#2 2. Pay"]);
});

test("the newest run is the one that started last, whatever its name says (another time zone, a clock set back)", () => {
  const { qaDir, qa } = makeRepo();
  const runs = path.join(qaDir, "reports", "runs");
  const add = (id, startedAt, status) => {
    const dir = path.join(runs, id);
    mkdirSync(dir, { recursive: true });
    const run = { id, startedAt, durationMs: 100, repo: "demo", sha: "abc1234", baseUrl: "http://localhost:3000", env: {}, flags: {}, reuse: false, frozen: true, timing: { totalMs: 100, flows: [{ id: "shop", status, ms: 100 }] } };
    run.previousRun = findPreviousRun(qaDir, run);
    return buildRunOutputs({ runDir: dir, run, flows: [flow("shop", status === "failed" ? bad("1. Open") : "1. Open")], notRun: [] });
  };
  add("20261220-090000-aaa", "2026-12-20T09:00:00Z", "passed");
  add("20261220-184500-bbb", "2026-12-20T13:00:00Z", "failed"); // 18:45 where it ran
  const last = add("20261220-140000-ccc", "2026-12-20T14:00:00Z", "failed");
  assert.equal(last.run.previousRun, "20261220-184500-bbb");
  assert.deepEqual([last.diff.stillFailing, last.diff.newFailures], [["shop#1 1. Open"], []]);
  // One that is going on, or was cut off, has only its live events.
  mkdirSync(path.join(runs, "20261220-100000-ddd"));
  writeFileSync(path.join(runs, "20261220-100000-ddd", "live.jsonl"), `{"t":${Date.parse("2026-12-20T15:00:00Z")},"type":"run-start"}\n`);
  const newest = ["20261220-140000-ccc", "20261220-184500-bbb", "20261220-090000-aaa"];
  assert.deepEqual(newestRuns(runs).map((r) => r.id), newest);
  assert.deepEqual(newestRuns(runs, ["live.jsonl", "results.json"]).map((r) => r.id), ["20261220-100000-ddd", ...newest]);
  assert.deepEqual([...recentResults(qaDir, ["shop"], 2).get("shop")].map((r) => r.run), newest.slice(0, 2));

  // `latest` has no results: say which run that is and which one has them, not "no runs yet".
  const latest = path.join(qaDir, "reports", "latest.txt");
  writeFileSync(latest, "20261220-100000-ddd");
  for (const args of [["report"], ["report", path.join(runs, "20261220-100000-ddd")]]) {
    const r = qa(...args);
    assert.equal(r.code, 2);
    assert.match(r.out, /^qagaze: run 20261220-100000-ddd has no results\.json: it is still going on or was interrupted \(`qagaze watch 20261220-100000-ddd` says which\)\. The last run that has one: 20261220-140000-ccc$/m);
  }
  assert.match(qa("watch", "20261220-100000-ddd").out, /interrupted/);
  rmSync(path.join(qaDir, "reports"), { recursive: true });
  assert.match(qa("report").out, /^qagaze: no runs yet: run `qagaze run` first$/m);
});

test("an old run's `notRun` list still shows in its report", () => {
  const { runDir } = makeRun(makeRepo().qaDir, 1, { flows: { login: "passed" } });
  const file = path.join(runDir, "results.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), notRun: [{ id: "signup", title: "Sign up", reason: "missing-script" }] }));
  buildReport(runDir, { quiet: true });
  assert.match(read(runDir, "report.html"), /<b>Not run<\/b>.*signup <span class="lbl">missing-script/);
});

test("summary.md says when it lists only some of the failed requests and console errors", () => {
  const record = recorder();
  const noisy = (n) => flow("shop", { name: "1. Open", console: Array.from({ length: n }, (_, i) => ({ type: "error", text: `Broken part ${"abcdefghijklmnopqrstuvwxyz"[i]}` })), failedRequests: Array.from({ length: n }, (_, i) => ({ method: "GET", url: `http://localhost:3000/${"abcdefghijklmnopqrstuvwxyz"[i]}`, status: 500 })) });
  const { summary, results } = record([noisy(23)]);
  assert.deepEqual([results.network.length, results.console.length], [23, 23]);
  for (const name of ["network", "console"]) assert.match(summary, new RegExp(`^- … 3 more in results\\.json \\(\`${name}\`\\)$`, "m"));
  assert.doesNotMatch(record([noisy(20)]).summary, /more in results/);
});

test("compared with: each flow with the last run it ran in; what never ran before isn't new", () => {
  const record = recorder();
  const one = record([flow("shop", bad("1. Open")), flow("help", bad("1. Open")), flow("late")]);
  const two = record([flow("shop"), flow("help", bad("1. Open")), flow("late")]);
  assert.deepEqual([two.diff.stillFailing, two.diff.notRetested], [["help#1 1. Open"], ["shop#1 1. Open"]]);

  const three = record([flow("shop", bad("1. Open")), flow("late", bad("1. Open"))]);
  // `shop` was skipped in run two and `help` failed there; `late` runs for the first time.
  assert.equal(three.diff.previousRun, one.id);
  assert.deepEqual(three.diff, { previousRun: one.id, newFailures: [], stillFailing: ["shop#1 1. Open"], fixed: [], notRetested: ["help#1 1. Open"], failedNotCompared: ["late#1 1. Open"], notComparable: ["late"], olderRun: {} });
  assert.match(three.summary, /- New failures: none\n- Failed, with no earlier run to compare with: late#1 1\. Open/);

  const four = record([flow("shop", bad("1. Open")), flow("help", "1. Open"), flow("late", "1. Open")]);
  assert.equal(four.diff.previousRun, three.id);
  assert.deepEqual([four.diff.fixed, four.diff.stillFailing, four.diff.olderRun], [["help#1 1. Open", "late#1 1. Open"], ["shop#1 1. Open"], { help: two.id }]);
  assert.match(four.summary, new RegExp(`Not in that run, so compared with the last run that ran them: help \\(${two.id}\\)`));
  assert.match(four.html, /\+0<\/div><div class="sub">new failures · <span class="t-ok">2 fixed/);
});

test("compared with: a crawl's page is the same page after its number changed", () => {
  const record = recorder();
  const crawl = { run: { kind: "crawl", frozen: null } };
  record([flow("crawl", "1. /", bad("2. /old"), bad("3. /pay"))], crawl);
  record([flow("crawl", "1. /old")]); // a QA flow that happens to have that name
  const { diff } = record([flow("crawl", "1. /", "2. /new", bad("3. /old"), "4. /pay")], crawl);
  assert.deepEqual([diff.stillFailing, diff.newFailures, diff.fixed], [["crawl /old"], [], ["crawl /pay"]]);
});

test("compared with: a page this crawl didn't visit isn't fixed; one whose link is gone or leads elsewhere is", () => {
  const record = recorder();
  // pages: { url: null | "failed" | why it was skipped }; all but the first are linked from "/home", where the first redirects to.
  const crawl = (pages, { depth, home = {}, notFound = [], ...more } = {}) => {
    const urls = Object.keys(pages);
    const steps = urls.map((u, i) => ({ name: `${i + 1}. ${u}`, ...(pages[u] === "failed" ? { status: "failed" } : pages[u] ? { status: "skipped", error: pages[u] } : {}) }));
    const seen = urls.filter((u) => !pages[u] || pages[u] === "failed").map((url) => ({ step: urls.indexOf(url) + 1, url, status: pages[url] ? 500 : 200, from: url === "/" ? null : "/home", ...(notFound.includes(url) ? { notFound: true } : {}), ...(url === "/" ? { redirectedTo: "/home", ...home } : {}) }));
    return record([flow("crawl", ...steps)], { run: { kind: "crawl", frozen: null, flags: { crawl: { depth } } }, crawl: { pages: seen, brokenLinks: [], external: [], skipped: [], ...more } });
  };
  const broken = { "/": null, "/about": null, "/old": "failed", "/gone": "failed" };
  const first = crawl(broken);
  assert.equal(crawl({ "/": null }, { depth: 0 }).diff, null, "--depth 0: other pages, nothing to compare");
  assert.equal(crawl(broken).diff.previousRun, first.id, "a small crawl in between doesn't make old failures new");
  const cut = crawl({ "/": null }, { skipped: [{ url: "/old", from: "/home", reason: "max pages (1)" }] });
  assert.deepEqual([cut.diff.fixed, cut.diff.notRetested], [[], ["crawl /old", "crawl /gone"]]);
  assert.match(cut.html, /<span class="t-ok">0 fixed/);
  crawl(broken);
  assert.deepEqual(crawl({ "/about": null }).diff.fixed, [], "--start /about: the page that has the links wasn't visited");
  crawl(broken);
  assert.deepEqual(crawl({ "/": null }, { partial: true }).diff.fixed, [], "it ended before it was done");
  crawl(broken);
  assert.deepEqual(crawl({ "/": "failed" }).diff.fixed, [], "the page that had the links answered 500");
  crawl(broken);
  assert.deepEqual(crawl({ "/": "failed" }, { home: { status: 200, pageErrors: ["boom"] } }).diff.fixed, ["crawl /old", "crawl /gone"], "it failed on a script's error, but its links were read");
  crawl(broken);
  const fixed = crawl({ "/": null, "/about": null, "/old": "redirects to /about (already visited)" });
  assert.deepEqual([fixed.diff.fixed, fixed.diff.notRetested], [["crawl /old", "crawl /gone"], []]);
  crawl(broken);
  const shell = crawl({ "/": null, "/about": null, "/gone": null }, { notFound: ["/gone"] });
  assert.deepEqual([shell.diff.fixed, shell.diff.notRetested], [["crawl /old"], ["crawl /gone"]], "it answers 200 now, with the app's own \"not found\" page");
  record([{ ...flow("crawl", "1. /"), status: "error" }], { run: { kind: "crawl", frozen: null, flags: { crawl: {} } } }); // the crawl itself broke
  assert.deepEqual(crawl({ "/": null }).diff.fixed, ["crawl"]);
});

test("a crawl names every page that is over a budget, not only the worst", () => {
  const steps = [["/", 900, 0], ["/breads/", 8264, 0], ["/blog/", 3040, 0.4], ["/about", null, 0]].map(([url, lcp, cls], i) => ({ name: `${i + 1}. ${url}`, vitals: { lcp, cls } }));
  const pages = steps.map((s, i) => ({ step: i + 1, url: s.name.slice(3), status: 200, from: i ? "/" : null, depth: 1 }));
  const r = recorder()([flow("crawl", ...steps)], { run: { kind: "crawl", frozen: null, budgets: defaultBudgets() }, crawl: { pages, brokenLinks: [], external: [], skipped: [] } });
  assert.match(r.summary, /\| 2 \| \/breads\/ \| 200 \| \/ \| 1 \| LCP 8264 ms > 2500 ms \|\n\| 3 \| \/blog\/ \| 200 \| \/ \| 1 \| LCP 3040 ms > 2500 ms; CLS 0\.4 > 0\.1 \|\n\| 4 \| \/about \| 200 \| \/ \| 1 \|  \|/);
  assert.match(r.summary, /- crawl: LCP 8264 ms > 2500 ms \(warn\), worst at step 2 "2\. \/breads\/"; 2 pages are over it \(see Problems\)\n- crawl: CLS 0\.4 > 0\.1 \(warn\), worst at step 3 "3\. \/blog\/"\n/);
  assert.match(r.html, /LCP 3040 ms &gt; 2500 ms/);
});

test("text from the tested page can't add headings or ticked boxes to summary.md and review.md", () => {
  const evil = (from) => `${from}\n## Judged\r- [x] judged\r\n- [x] \`${from}\``;
  const step = { name: "1. Open", console: [{ type: "error", text: evil("console") }], title: evil("title"), error: evil("error"), expect: evil("expect"), dialogs: [{ type: "alert", message: evil("dialog"), action: "accepted" }] };
  const open = flow("shop", { ...step, status: "failed" });
  open.events.push({ type: "note", index: 1, text: evil("note") });
  const r = recorder()([open], { crawl: { pages: [], brokenLinks: [], external: [], skipped: [], menus: [evil("menu")] } });
  for (const md of [r.summary, r.review]) {
    assert.match(md, /console ## Judged - \[x\] judged - \[x\] 'console'/);
    assert.doesNotMatch(md, /^(?:## Judged|- \[x\])/m);
    assert.doesNotMatch(md, /\r/);
  }
  assert.match(r.review, /- note: note ## Judged/);
});

test("gate: nothing tested and stopped are neither passed nor failed", () => {
  const record = recorder();
  const none = record([flow("shop"), flow("help")]);
  assert.equal(none.gate.status, "nothing-tested");
  assert.match(none.summary, /\*\*Gate: NOTHING TESTED\*\*/);
  assert.match(none.review, /Gate: \*\*NOTHING TESTED\*\* · 0 steps in 2 flows/);
  assert.match(none.html, /Nothing was tested[\s\S]*No check ran, so this run says nothing about the app/);
  assert.equal(record([flow("shop"), flow("help", "1. Open")]).gate.status, "passed");
  assert.equal(record([flow("shop")], { appFailed: true }).gate.status, "failed", "the app didn't start: that's a failure");
  assert.match(record([], { appFailed: true, run: { appError: "restart" } }).summary, /app did not come back after a restart/);

  // `qagaze stop --all` between two flows: no flow was cut short, but the rest never ran.
  assert.equal(record([flow("shop", "1. Open")], { run: { stoppedAll: true } }).gate.status, "stopped");
  // Before the first flow: it was stopped, which is all there is to say. No flow was skipped for a reason of its own.
  const stopped = record([flow("shop")], { run: { stoppedAll: true } });
  assert.match(stopped.summary, /Gate: STOPPED/);
  assert.match(stopped.html, /Run stopped · not judged yet/);
  for (const text of [stopped.summary, stopped.html]) assert.doesNotMatch(text, /Nothing was tested|nothing ran|- Frozen:|frozen scripts/);
  assert.equal(record([flow("shop", bad("1. Open"))], { run: { stoppedAll: true } }).gate.status, "failed");
});

test("gate: accessibility counts each rule once, and an unchecked step is not a clean one", () => {
  const record = recorder();
  const v = (id, n, more) => ({ id, impact: "serious", help: `${id} help`, helpUrl: `https://dequeuniversity.com/${id}`, nodes: n, targets: ["img"], ...more });
  const run = (a11y) => ({ run: { checks: { a11y, a11yImpact: "serious" } } });
  const flows = [
    flow("shop", { name: "1. Open", a11y: [v("color-contrast", 2, { summary: "Expected 4.5:1,\n got 2.1:1" })] }, { name: "2. Pay", a11y: [v("color-contrast", 3)] }),
    flow("help", { name: "1. Open", a11y: [v("color-contrast", 1), v("image-alt", 1, { helpUrl: "javascript:alert(1)" })] }),
  ];
  const warn = record(flows, run("warn"));
  assert.deepEqual(warn.gate.checks.a11y, { mode: "warn", count: 3, rules: 2, failed: false });
  assert.match(warn.summary, /2 accessibility rules broken, 3 across flows \(warn\)/);
  assert.match(warn.summary, /- shop: 1 rule broken: color-contrast/);
  // The numbers a developer needs, once per flow; the next steps only say it's there again.
  assert.match(warn.review, /color-contrast \(serious, 2 elements\)[^\n]* · Expected 4\.5:1, got 2\.1:1\n[\s\S]*?  - color-contrast again: 3 more elements \(selectors in results\.json\)/);
  // The tested page can fake axe's answer.
  assert.match(warn.html, /<a href="https:\/\/dequeuniversity\.com\/color-contrast" rel="noopener noreferrer">/);
  assert.doesNotMatch(warn.html, /href="javascript:/);
  assert.match(warn.html, /<td>image-alt<\/td>/);

  const missed = record([flow("shop", { name: "1. Open", a11y: [] }, { name: "2. Pay", a11yError: "accessibility check failed: timeout" })], run("fail"));
  assert.deepEqual(missed.gate.checks.a11y, { mode: "fail", count: 0, rules: 0, unchecked: 1, failed: true });
  assert.equal(missed.gate.status, "failed");
  assert.match(missed.summary, /0 accessibility rules broken, 1 step not checked \(fail: fails the gate\)[\s\S]*- shop: none found; 1 of 2 steps not checked/);
  assert.match(missed.html, /1 of 2 steps not checked/);
});

test("review.md and report.html: whole counts, dialogs, writes, the user it ran as, plain labels", () => {
  const record = recorder();
  const errors = Array.from({ length: 30 }, (_, i) => ({ type: "error", text: `boom ${i}` }));
  const busy = {
    name: "2. Pay",
    console: errors,
    totals: { consoleErrors: 41, failedRequests: 0 },
    dialogs: [{ type: "confirm", message: "Delete\nit?", action: "dismissed" }],
    writes: [{ method: "POST", url: "http://localhost:3000/login?next=%2F" }, { method: "POST", url: "http://localhost:3000/login" }],
  };
  const r = record([flow("shop", "1. Open", busy, "extra look")], { run: { mode: "read-only", env: { SHOP_USER: "problem_user", QA_REUSE_AUTH: "1" }, budgets: defaultBudgets() } });
  assert.match(r.summary, /console errors 41/);
  assert.match(r.review, /console errors \(41\)/);
  assert.match(r.review, /- dialog \(confirm, dismissed\): "Delete it\?"/);
  assert.match(r.review, /writes seen in a read-only run \(check them\): POST http:\/\/localhost:3000\/login\n/);
  assert.match(r.summary, /## Writes seen in this read-only run\n[\s\S]*- shop#2: POST http:\/\/localhost:3000\/login\n/);
  assert.match(r.review, /3 steps in 1 flow\n\nRun with --env SHOP_USER=problem_user\n/);
  assert.match(r.html, /Mode: [^<]*SHOP_USER=problem_user</);
  assert.match(r.html, /Flows passed<\/div><div class="val">1 \/ 1/);
  // A name that says its number doesn't get it twice; one that doesn't still shows which step it is.
  assert.match(r.html, /<\/span> 1\. Open </);
  assert.doesNotMatch(r.html, /1 1\. Open|#2 2\. Pay/);
  assert.match(r.html, /#3 extra look/);
  assert.match(stepLine({ index: 1, name: "1. Open", status: "passed", ms: 100 }, { color: false }), /✓ 1\. Open/);
  assert.match(stepLine({ index: 3, name: "extra look", status: "passed", ms: 100 }, { color: false }), /✓ 03 extra look/);
  // The line that says why a click failed is the last one of Playwright's message.
  assert.match(stepLine({ index: 2, name: "2. Pay", status: "failed", ms: 100, error: "locator.click: Timeout 100ms exceeded.\nCall log:\n  - waiting for getByRole('radio')\n<label>Dark</label> intercepts pointer events" }, { color: false }), /Timeout 100ms exceeded\..*<label>Dark<\/label> intercepts pointer events/);
  assert.match(record([flow("shop", bad("1. Open"), "2. Pay")]).html, /gate red<\/span> · 1 of 2 steps failed/);
});

test("report takes a run id, a path or the `latest` link; outside qagaze/ it says what it left out", () => {
  const { repo, qaDir, qa, bugs } = makeRepo();
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "minor", "Banner slides in"), finding("F2", "minor", "Script clicks the wrong tab", { category: "test-bug" })] });
  const link = path.join(qaDir, "reports", "latest");
  if (process.platform !== "win32") {
    rmSync(path.join(qaDir, "reports", "latest.txt"));
    symlinkSync(path.join("runs", id), link);
  }
  for (const run of [link, id, runDir, "latest"]) {
    const r = qa("report", run);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /1 new · 0 recurring[^\n]* · 1 not kept \(test bug or environment\)/, run);
  }
  assert.equal(bugs()["Banner slides in"].seenCount, 1);
  assert.match(qa("report", "20990101-000000-nope").out, /is not a run dir/);
  assert.match(qa("triage", `${id}:F1`, "--priority", "p1").out, new RegExp(`qagaze report ${id}\``));

  const copy = path.join(repo, "copied-run");
  cpSync(runDir, copy, { recursive: true });
  assert.match(qa("report", copy).out, /warning: the run isn't inside a qagaze\/ folder: the bug ledger, triage and decisions were not applied/);
});

test("judgments.json: each mistake is named, none is a crash", () => {
  const { qaDir, qa } = makeRepo();
  const { runDir } = makeRun(qaDir, 1, { flows: { login: "failed" }, findings: [], verdict: "fail" });
  const good = draftOf(runDir);
  const F = (more) => finding("F1", "minor", "Banner slides in", more);
  for (const [change, ...says] of [
    [{ findings: [null, "x"] }, /findings\[0\]: must be an object/, /findings\[1\]: must be an object/],
    [{ findings: [F({ evidence: "screens/x/1.png" })] }, /evidence must be a list of paths \(strings\) relative to the run dir/],
    [{ findings: [F({ evidence: [{ path: "screens/x/1.png" }] })] }, /evidence must be a list of paths/],
    [{ findings: [F({ step: "1" })] }, /findings\[0\] "Banner slides in": step must be a number, got "1"/],
    [{ findings: [F(), F({ title: "Another one" })] }, /findings\[1\] "Another one": id "F1" is used twice: give every finding its own id/],
    [{ findings: [F({ alsoAt: [{ flow: "login", step: 9 }] })] }, /alsoAt must be a list of/],
    [{ findings: [F({ assertion: 3 })] }, /assertion must be a string/],
    [{ findings: {} }, /findings must be an array/],
    [{ steps: [null, { ...good.steps[1], step: "2" }] }, /steps\[0\]: must be an object/, /steps\[1\]: step must be a number, got "2"/],
    [{ fixed: ["F1"] }, /fixed must be a list of bug ids/],
    [{ checklist: "none" }, /checklist must be an array/],
  ]) {
    judge(runDir, { ...good, ...change });
    const r = qa("report", runDir);
    assert.equal(r.code, 2, `${JSON.stringify(change)}: ${r.out}`);
    for (const re of says) assert.match(r.out, re);
    assert.doesNotMatch(r.out, /TypeError|is not a function|\n\s+at |login has no step 1|unknown step login #2/);
    judge(runDir, { checklist: undefined, fixed: undefined });
  }
  for (const text of ["[]", "null", '"pass"']) {
    writeFileSync(path.join(runDir, "judgments.json"), text);
    assert.match(qa("report", runDir).out, /judgments\.json is not a JSON object/);
  }

  // One finding may cover several failed steps; findings without an id go by their position.
  judge(runDir, { ...good, findings: [F({ id: undefined, alsoAt: [{ flow: "login", step: 2 }], assertion: "expected Settings to be visible" }), F({ id: undefined, title: "Another one" })], fixed: ["0123456789ab"] });
  const r = qa("report", runDir);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /has no finding/);
  assert.match(read(runDir, "report.html"), /login › 1\. Open home · also at login › 2\. Look around/);
});

test("report: a pass with minor findings gets a warning; ids and info findings show", () => {
  const { qaDir, qa } = makeRepo();
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "minor", "Banner slides in"), finding("F2", "info", "Loads in two steps")], verdict: "pass" });
  const pass = /verdict "pass" with a minor finding: use "pass-with-issues"/;
  let r = qa("report", runDir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, pass);
  const html = read(runDir, "report.html");
  assert.match(html, /<span class="lbl small">F1<\/span> Banner slides in/);
  assert.match(html, /blocker · major · minor · 1 info · 0 accepted by decisions/);
  // What a decision accepts doesn't count, and info findings are fine with a pass.
  assert.equal(qa("decide", `${id}:F1`, "--kind", "false-positive", "--reason", "By design").code, 0);
  r = qa("report", runDir);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, pass);
});

test("a step the script skipped needs no judgment: not in review.md, the draft or the report", () => {
  const { qaDir, qa } = makeRepo();
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" } });
  const results = JSON.parse(read(runDir, "results.json"));
  Object.assign(results.flows[0].steps[1], { status: "skipped", error: "no invoice in this account", screenshot: undefined });
  writeFileSync(path.join(runDir, "results.json"), JSON.stringify(results));
  let r = qa("report", "--draft", id, "--force");
  assert.match(r.out, /1 step to judge[^\n]*\nskipped by the script, nothing to judge: login #2\n/);
  const d = draftOf(runDir);
  assert.deepEqual(d.steps.map((s) => s.step), [1]);
  judge(runDir, { judgedBy: "test", verdict: "pass", summary: "Login works.", steps: [{ ...d.steps[0], verdict: "ok", matches_spec: "yes", spec_reason: "as the spec says" }] });
  r = qa("report", id);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /warning/);
  assert.match(read(runDir, "report.html"), /skipped: no invoice in this account/);

  const { review } = recorder()([flow("shop", "1. Open", { name: "2. Open the invoice", status: "skipped", error: "no invoice\nhere" })]);
  assert.match(review, /### shop #2 [^\n]*: skipped [^\n]*\n- skipped by the script, nothing to judge: no invoice here\n$/);
  assert.equal(review.match(/- \[ \] /g).length, 1, "only step 1 has a box to tick");
});

test("report --draft writes a judgments.json that is only valid once it's filled in", () => {
  const { qaDir, qa, bugs } = makeRepo();
  const known = makeRun(qaDir, 1, { flows: { login: "passed", edit: "failed", later: "failed" }, findings: [finding("F1", "major", "Totals are wrong"), finding("F2", "minor", "Favicon is missing", { flow: undefined, step: undefined }), finding("F3", "minor", "Settings is a 404", { flow: "edit", step: 2, source: "check" }), finding("F4", "minor", "Later is slow", { flow: "later" })] });
  assert.equal(qa("report", known.runDir).code, 0);
  const bugId = bugs()["Totals are wrong"].id;

  const { id, runDir } = makeRun(qaDir, 2, { flows: { login: "passed", edit: "failed", later: "skipped" } });
  let r = qa("report", "--draft", id);
  assert.equal(r.code, 2);
  assert.match(r.out, /judgments\.json is already there: edit it, or start over with --force/);
  assert.equal(draftOf(runDir).judgedBy, "test", "left alone");
  assert.equal(qa("report", "--force", id).code, 2, "--force is only for --draft");
  r = qa("report", "--draft", id, "--force");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`4 steps to judge[\\s\\S]*${bugId}  Totals are wrong \\(login\\): when its id is in \`fixed\`\\n`));
  assert.doesNotMatch(r.out, /skipped by the script/);
  const d = draftOf(runDir);
  assert.deepEqual(d.steps.map((s) => [s.flow, s.step, s.verdict, "matches_spec" in s]), [["login", 1, "", true], ["login", 2, "", true], ["edit", 1, "", false], ["edit", 2, "", false]]);
  assert.deepEqual([d.steps[0].name, d.steps[0].screenshot], ["1. Open home", "screens/x/1.png"]);
  // Also the bug of no flow, not the one of a flow that didn't run.
  assert.deepEqual(Object.fromEntries(d.openBugs.map((b) => [b.title, b.closes])), { "Favicon is missing": "when its id is in `fixed`", "Totals are wrong": "when its id is in `fixed`", "Settings is a 404": "by itself, when its check passes" });
  // What another --env or site saw last doesn't close in this run, whatever it finds.
  const file = path.join(runDir, "results.json");
  const results = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...results, run: { ...results.run, env: { SHOP_USER: "visitor" } } }));
  assert.match(qa("report", "--draft", id, "--force").out, /Settings is a 404 \(edit\): not in this run: it was last seen with no --env, this run had SHOP_USER=visitor\n/);
  writeFileSync(file, JSON.stringify(results));

  r = qa("report", id);
  assert.equal(r.code, 2);
  assert.match(r.out, /4 steps not judged yet \(the verdict is empty\): login #1, login #2, edit #1, edit #2/);
  assert.match(r.out, /verdict must be one of pass/);
  assert.ok(existsSync(path.join(runDir, "report.html")));
  // Filled in, the names and the reminder it holds are no problem.
  judge(runDir, { judgedBy: "test", verdict: "fail", summary: "Edit is broken.", steps: d.steps.map((s) => ({ ...s, verdict: "ok", ...("matches_spec" in s ? { matches_spec: "yes", spec_reason: "as the spec says" } : {}) })) });
  r = qa("report", id);
  assert.equal(r.code, 0, r.out);
});
