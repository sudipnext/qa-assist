// Page budgets (console errors, failed requests, LCP, CLS).
//   - runtime under the harness: step vitals against the fixture app with and without the planted bugs
//   - collect: budgets per flow, the warn/fail gate (buildRunOutputs, no browser)
//   - config + flow front matter: defaults, validation, overrides
//   - the CLI end to end: qa.config.json budgets in fail mode, a flow's front matter loosening one
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRunOutputs } from "../src/collect.mjs";
import { defaultBudgets, evaluateBudgets, loadBudgets, parseFlowBudgets, resolveBudgets } from "../src/budgets.mjs";
import { checkFlows, listFlows, parseFrontMatter } from "../src/flows.mjs";
import { checkCounts } from "../src/report.mjs";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser, loadConfig, UsageError } from "../src/util.mjs";
import "./helpers.mjs"; // its temp folder

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const HARNESS = path.join(ROOT, "src", "harness.mjs");
const SERVER = path.join(here, "fixtures", "app", "server.mjs");
const CLI = path.join(ROOT, "bin", "qagaze.mjs");
const BUGS = "console-error,api-500,slow-page,layout-shift";
const bundled = await playwrightChromium();
const QA_BROWSER_PATH = bundled ? "" : (findBrowser({}) ?? ""); // the harness takes the browser from the runner
const ready = bundled || QA_BROWSER_PATH;
const noBrowser = !ready && "no Chromium installed";

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

async function startApp(bugs) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port) };
  delete env.FIXTURE_BUGS;
  if (bugs) env.FIXTURE_BUGS = bugs;
  const proc = spawn(process.execPath, [SERVER], { env, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return { base, proc };
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  proc.kill();
  throw new Error("fixture app didn't start");
}

let tmp;
let buggy;
let clean;
before(async () => {
  tmp = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "qa-budgets-"));
  if (noBrowser) return;
  [buggy, clean] = await Promise.all([startApp(BUGS), startApp("")]);
});
after(() => {
  buggy?.proc.kill();
  clean?.proc.kill();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function runScript(name, base) {
  const runDir = path.join(tmp, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  const r = spawnSync(process.execPath, [HARNESS, path.join(here, "fixtures", "pw", `${name}.mjs`)], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, QA_RUN_DIR: runDir, QA_FLOW_ID: name, QA_BASE_URL: base, QA_HEADED: "", QA_BROWSER_PATH, QA_A11Y: "off", QA_TRACE: "off" },
  });
  const events = r.stdout.split("\n").filter((l) => l.startsWith("QA_EVENT ")).map((l) => JSON.parse(l.slice(9)));
  return { code: r.status, stderr: r.stderr, events, steps: events.filter((e) => e.type === "step"), end: events.find((e) => e.type === "flow-end") };
}

const flowResult = (id, events, extra = {}) => ({ id, title: id, tags: [], spec: null, script: `scripts/${id}.flow.mjs`, scriptState: "ok", specSteps: [], status: "passed", ms: 20, events, artifacts: [], harness: null, ...extra });
function outputs(flows, budgets = defaultBudgets()) {
  const runDir = mkdtempSync(path.join(tmp, "out-"));
  const run = { id: "r1", startedAt: new Date().toISOString(), repo: "x", durationMs: 100, tool: "0.6.0", engine: "playwright", checks: { a11y: "off" }, budgets };
  const out = buildRunOutputs({ runDir, run, flows, notRun: [], ignoreRequests: ["/favicon.ico"] });
  return { out, read: (f) => readFileSync(path.join(runDir, f), "utf8") };
}
const summary = (budgets) => budgets.map((b) => [b.name, b.breached, b.step]);

test("runtime: steps record vitals; the planted bugs breach all four budgets, the clean app none", { skip: noBrowser, timeout: 180_000 }, () => {
  const bad = runScript("budgets", buggy.base);
  assert.equal(bad.code, 0, bad.stderr);
  assert.equal(bad.end.status, "passed", bad.end.error);
  assert.ok(bad.steps.every((s) => s.vitals && typeof s.vitals.cls === "number"), "every step has vitals");
  const [, , , help, week] = bad.steps;
  assert.ok(help.vitals.lcp > 2500, `slow-page LCP ${help.vitals.lcp}`);
  assert.ok(week.vitals.cls > 0.1, `layout-shift CLS ${week.vitals.cls}`);
  assert.ok(bad.steps[0].vitals.lcp < 2500, "home paints fast");

  const { out, read } = outputs([flowResult("budgets", bad.events)]);
  const f = out.flows[0];
  assert.deepEqual(summary(f.budgets), [
    ["consoleErrors", true, 2], // /blog throws (and /pricing logs its 500): the first step with the most
    ["failedRequests", true, 3],
    ["lcpMs", true, 4],
    ["cls", true, 5],
  ]);
  assert.equal(f.budgets.find((b) => b.name === "failedRequests").actual, 1);
  assert.equal(f.steps[3].vitals.lcp, help.vitals.lcp, "results.json keeps the step's vitals");
  assert.equal(out.gate.status, "passed", "warn mode: listed, the gate ignores them");
  assert.deepEqual(out.gate.checks.budgets, { mode: "warn", count: 4, failing: 0, failed: false });
  assert.match(read("summary.md"), /- budgets: LCP \d+ ms > 2500 ms \(warn\), worst at step 4 "open help"/);
  assert.match(read("summary.md"), /- budgets: CLS 0\.\d+ > 0\.1 \(warn\), worst at step 5 "open hello-week"/);

  const ok = runScript("budgets", clean.base);
  assert.equal(ok.end.status, "passed", ok.end.error);
  const c = outputs([flowResult("budgets", ok.events)]);
  assert.deepEqual(
    c.out.flows[0].budgets.map((b) => [b.name, b.breached]),
    [["consoleErrors", false], ["failedRequests", false], ["lcpMs", false], ["cls", false]],
    JSON.stringify(c.out.flows[0].budgets),
  );
  assert.equal(c.out.gate.budgets, 0);
  assert.match(c.read("summary.md"), /## Budgets[\s\S]*- none breached/);
});

// ---------------------------------------------------------------- collect + gate (no browser)

const step = (index, { lcp = 100, cls = 0, errors = 0, failed = [] } = {}) => ({
  type: "step",
  index,
  name: `${index}. step`,
  status: "passed",
  ms: 5,
  console: Array.from({ length: errors }, (_, i) => ({ type: "error", text: `boom ${i}` })).concat([{ type: "warning", text: "not counted" }]),
  failedRequests: failed.map((url) => ({ status: 500, method: "GET", url })),
  vitals: { lcp, cls },
});
const sample = () => [
  flowResult("slow", [step(1, { lcp: 900 }), step(2, { lcp: 3200, cls: 0.05 }), step(3, { lcp: 3600, errors: 1 }), step(4, { lcp: 3600, errors: 2 })]),
  flowResult("noisy", [step(1, { failed: ["http://x/api/a", "http://x/favicon.ico"] }), step(2, { cls: 0.3, failed: ["http://x/api/b"] })]),
];

test("collect: actual, max and the step where the max happened; ignoreRequests still applies", () => {
  const { out } = outputs(sample());
  const [slow, noisy] = out.flows;
  const by = (f) => Object.fromEntries(f.budgets.map((b) => [b.name, b]));
  assert.deepEqual(by(slow).lcpMs, { name: "lcpMs", max: 2500, actual: 3600, mode: "warn", breached: true, step: 3 });
  assert.deepEqual(by(slow).consoleErrors, { name: "consoleErrors", max: 0, actual: 3, mode: "warn", breached: true, step: 4 }, "warnings don't count");
  assert.deepEqual(by(slow).failedRequests, { name: "failedRequests", max: 0, actual: 0, mode: "warn", breached: false, step: null });
  assert.equal(by(slow).cls.breached, false);
  assert.deepEqual(by(noisy).failedRequests, { name: "failedRequests", max: 0, actual: 2, mode: "warn", breached: true, step: 1 }, "favicon is ignored");
  assert.deepEqual(by(noisy).cls, { name: "cls", max: 0.1, actual: 0.3, mode: "warn", breached: true, step: 2 });
  assert.equal(out.gate.budgets, 4);
  // No vitals (e.g. older runtime) and no steps: nothing measured, nothing breached.
  assert.deepEqual(evaluateBudgets(defaultBudgets(), [{ index: 1, console: [], failedRequests: [] }]).find((b) => b.name === "lcpMs"), { name: "lcpMs", max: 2500, actual: null, mode: "warn", breached: false, step: null });
  assert.deepEqual(evaluateBudgets(defaultBudgets(), []), []);
});

test("collect: the whole counts decide, not the lists cut to 30; an ignored request's console error doesn't count", () => {
  const at = (p) => `http://x${p}`;
  const gone = "Failed to load resource: the server responded with a status of 404 (Not Found)";
  const cut = { ...step(1, { errors: 30 }), totals: { consoleErrors: 45, failedRequests: 0 } };
  // From a runtime that wasn't told what to ignore: what is left out here comes off its counts.
  const favicon = {
    ...step(2, { failed: [at("/favicon.ico"), at("/api/a")] }),
    console: [{ type: "error", text: gone, url: at("/favicon.ico") }, { type: "error", text: gone, url: at("/logo.svg?v=2") }, { type: "error", text: "boom", url: at("/favicon.ico") }],
    totals: { consoleErrors: 3, failedRequests: 2 },
    expectedRequests: [{ status: 401, method: "POST", url: at("/login") }],
    dialogs: [{ type: "alert", message: "Sorting is\nbroken!", action: "dismissed" }],
  };
  const { out, read } = outputs([flowResult("a", [cut, favicon])]);
  const [errors, requests] = out.flows[0].budgets;
  assert.deepEqual([errors.actual, errors.step, requests.actual], [47, 1, 1]);
  assert.deepEqual(out.flows[0].steps[1].totals, { consoleErrors: 2, failedRequests: 1 });
  const review = read("review.md");
  assert.match(review, /- console errors \(45\): /);
  assert.match(review, /- console errors \(2\): `Failed to load resource: [^`]* \(http:\/\/x\/logo\.svg\)`; `boom`/, "the file that is missing, without its query");
  assert.match(review, /- dialog \(alert, dismissed\): "Sorting is broken!"/);
  assert.match(review, /- expected error answers \(the step's `expectStatus`, not counted\): POST http:\/\/x\/login → 401/);
  assert.ok(out.console.some((m) => m.text.endsWith("(http://x/logo.svg)")), "so two missing files are two lines in summary.md");
  assert.match(read("report.html"), /dialog: alert \(dismissed\): Sorting is\nbroken!/);
  assert.match(read("report.html"), /console: Failed to load resource: .* \(http:\/\/x\/logo\.svg\)/);
});

test("gate: warn lists breaches, fail fails the gate, off checks nothing; old results show no budgets", () => {
  const warn = outputs(sample());
  assert.equal(warn.out.gate.status, "passed");
  assert.deepEqual(warn.out.gate.checks.budgets, { mode: "warn", count: 4, failing: 0, failed: false });
  assert.match(warn.read("summary.md"), /Gate: PASSED\*\*: 2 passed, 0 failed, 0 skipped · 4 budget breaches \(warn\)/);
  assert.match(warn.read("summary.md"), /- slow: console errors 3 > 0 \(warn\), worst at step 4 "4\. step"/);
  const review = warn.read("review.md");
  assert.match(review, /Budgets \(console errors, failed requests, LCP, CLS\): 4 breaches, listed under the flow/);
  assert.match(review, /## slow: slow[^\n]*\n- budget breached: console errors 3 > 0 \(warn\)/);
  assert.match(review, /### slow #3 3\. step: passed[\s\S]*?- vitals: LCP 3600 ms · CLS 0\n- budget breached, worst here: LCP 3600 ms > 2500 ms \(warn\)/);
  const html = warn.read("report.html");
  assert.match(html, /Budgets: 2 breached<\/div>/);
  assert.match(html, /<span class="pill warn">over \(warn\)<\/span><\/td><td>LCP<\/td><td>3600 ms<\/td><td data-l="max">2500 ms<\/td><td>3\. step<\/td>/);
  assert.match(html, /<span class="pill ok">ok<\/span><\/td><td>Failed requests<\/td><td>0<\/td><td data-l="max">0<\/td><td><\/td>/);

  // lcpMs in fail mode: its breach fails the gate; the other breaches stay warnings.
  const fail = outputs(sample(), loadBudgets({ lcpMs: { mode: "fail" } }));
  assert.equal(fail.out.gate.status, "failed");
  assert.equal(fail.out.gate.failed, 0, "no flow failed: a budget failed the gate");
  assert.deepEqual(fail.out.gate.checks.budgets, { mode: "fail", count: 4, failing: 1, failed: true });
  assert.match(fail.read("summary.md"), /Gate: FAILED\*\*: .* · 4 budget breaches \(fail: 1 fail the gate\)/);
  assert.match(fail.read("summary.md"), /- slow: LCP 3600 ms > 2500 ms \(fail: fails the gate\), worst at step 3/);
  assert.match(fail.read("report.html"), /gate red · budgets/);
  assert.match(fail.read("report.html"), /<span class="pill bad">over \(fail\)<\/span>/);
  // Every breach in fail mode.
  const allFail = Object.fromEntries(Object.keys(defaultBudgets()).map((k) => [k, "fail"]));
  assert.match(outputs(sample(), loadBudgets(allFail)).read("summary.md"), /· 4 budget breaches \(fail: fails the gate\)/);
  // Fail mode with nothing over: green.
  assert.equal(outputs([flowResult("ok", [step(1)])], loadBudgets(allFail)).out.gate.status, "passed");

  const allOff = Object.fromEntries(Object.keys(defaultBudgets()).map((k) => [k, "off"]));
  const off = outputs(sample(), loadBudgets(allOff));
  assert.equal(off.out.gate.status, "passed");
  assert.deepEqual(off.out.gate.checks.budgets, { mode: "off", count: 0, failing: 0, failed: false });
  assert.deepEqual(off.out.flows[0].budgets, []);
  assert.doesNotMatch(off.read("summary.md"), /budget|Budgets/);

  // A result from before budgets (no run.budgets, no flow budgets): nothing checked, nothing shown.
  const old = outputs(sample(), null);
  assert.equal(old.out.gate.checks.budgets.mode, "off");
  assert.doesNotMatch(old.read("summary.md"), /budget/i);
  assert.equal(checkCounts({ checks: { a11y: { mode: "warn", count: 1, failed: false } } }), " · 1 accessibility rule broken (warn)");
});

test("gate: a flow's own budgets (front matter) override the run's", () => {
  const [slow, noisy] = sample();
  slow.budgets = resolveBudgets(defaultBudgets(), { lcpMs: "4000", consoleErrors: "3 fail" });
  noisy.budgets = resolveBudgets(loadBudgets({ cls: { mode: "fail" } }), "{ cls: off, failedRequests: fail }");
  const { out } = outputs([slow, noisy]);
  const [s, n] = out.flows;
  assert.deepEqual(summary(s.budgets), [["consoleErrors", false, 4], ["failedRequests", false, null], ["lcpMs", false, 3], ["cls", false, 2]]);
  assert.equal(s.budgets[0].mode, "fail");
  assert.deepEqual(n.budgets.map((b) => b.name), ["consoleErrors", "failedRequests", "lcpMs"], "cls off for this flow");
  assert.deepEqual(n.budgets[1], { name: "failedRequests", max: 0, actual: 2, mode: "fail", breached: true, step: 1 });
  assert.equal(out.gate.status, "failed");
  assert.deepEqual(out.gate.checks.budgets, { mode: "fail", count: 1, failing: 1, failed: true });
});

// ---------------------------------------------------------------- config + front matter

test("config: budgets defaults, shorthands and validation", () => {
  assert.deepEqual(loadBudgets(undefined), {
    consoleErrors: { max: 0, mode: "warn" },
    failedRequests: { max: 0, mode: "warn" },
    lcpMs: { max: 2500, mode: "warn" },
    cls: { max: 0.1, mode: "warn" },
  });
  const b = loadBudgets({ lcpMs: 4000, cls: "fail", consoleErrors: { max: 2, mode: "off" }, failedRequests: { mode: "fail" } });
  assert.deepEqual(b.lcpMs, { max: 4000, mode: "warn" });
  assert.deepEqual(b.cls, { max: 0.1, mode: "fail" });
  assert.deepEqual(b.consoleErrors, { max: 2, mode: "off" });
  assert.deepEqual(b.failedRequests, { max: 0, mode: "fail" });
  for (const bad of [{ ttfb: 100 }, { lcpMs: -1 }, { lcpMs: "loud" }, { cls: { max: 0.1, mode: "error" } }, { cls: { limit: 1 } }, [1], "x"])
    assert.throws(() => loadBudgets(bad), UsageError, JSON.stringify(bad));

  const dir = mkdtempSync(path.join(tmp, "cfg-"));
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ budgets: { lcpMs: { max: 3000, mode: "fail" } } }));
  assert.deepEqual(loadConfig(dir).budgets.lcpMs, { max: 3000, mode: "fail" });
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ budgets: { lcpMs: { max: "fast" } } }));
  assert.throws(() => loadConfig(dir), /budgets\.lcpMs\.max/);
  const tpl = JSON.parse(readFileSync(path.join(ROOT, "templates", "qagaze", "qa.config.json"), "utf8"));
  assert.deepEqual(loadBudgets(tpl.budgets), defaultBudgets(), "the template spells out the defaults");
});

test("front matter: budgets as an indented block or inline; bad values are usage errors", () => {
  const { meta } = parseFrontMatter("---\nid: help\nbudgets:   # this flow only\n  lcpMs: 4000 fail   # slow on purpose\n  cls: off\ntags: [x]\n  stray: 1\n---\nbody");
  assert.deepEqual(meta.budgets, { lcpMs: "4000 fail", cls: "off" });
  assert.deepEqual(meta.tags, ["x"], "indented lines after a key with a value are ignored");
  assert.equal(meta.stray, undefined);
  assert.deepEqual(parseFlowBudgets(meta.budgets), { overrides: { lcpMs: { max: 4000, mode: "fail" }, cls: { mode: "off" } }, problems: [] });
  assert.deepEqual(parseFlowBudgets("{ consoleErrors: 2, failedRequests: fail }").overrides, { consoleErrors: { max: 2 }, failedRequests: { mode: "fail" } });
  assert.deepEqual(resolveBudgets(defaultBudgets(), meta.budgets).lcpMs, { max: 4000, mode: "fail" });
  assert.deepEqual(resolveBudgets(defaultBudgets(), null), defaultBudgets());
  for (const bad of ["4000", "{ ttfb: 3 }", "{ lcpMs: fast }", "{ lcpMs: fail 4000 }"]) assert.ok(parseFlowBudgets(bad).problems.length, bad);

  const qaDir = mkdtempSync(path.join(tmp, "fm-"));
  mkdirSync(path.join(qaDir, "flows"));
  writeFileSync(path.join(qaDir, "flows", "help.md"), "---\nid: help\nbudgets:\n  lcpMs: 4000\n---\n## Steps\n1. Open help\n");
  const flows = listFlows(qaDir);
  assert.deepEqual(flows[0].budgets, { lcpMs: "4000" });
  checkFlows(flows);
  writeFileSync(path.join(qaDir, "flows", "help.md"), "---\nid: help\nbudgets:\n  lcp: 4000\n---\n## Steps\n1. Open help\n");
  assert.throws(() => checkFlows(listFlows(qaDir)), /help: budgets: lcp: unknown budget/);
});

// ---------------------------------------------------------------- CLI

test("cli: budgets in fail mode fail the gate; a flow's front matter loosens its own", { skip: noBrowser, timeout: 300_000 }, async () => {
  const port = await freePort();
  const repo = mkdtempSync(path.join(tmp, "repo-"));
  cpSync(SERVER, path.join(repo, "server.mjs"));
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } });
  assert.equal(qa("init", "--dir", repo).status, 0);
  const qaDir = path.join(repo, "qagaze");
  const cfgPath = path.join(qaDir, "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app = { ...cfg.app, baseUrl: `http://127.0.0.1:${port}`, start: `FIXTURE_BUGS=slow-page PORT=${port} PID_FILE=server.pid node server.mjs`, stop: "kill $(cat server.pid)", healthPath: "/healthz", startTimeoutSec: 20 };
  cfg.checks = { a11y: "off" };
  cfg.budgets = { lcpMs: { max: 2500, mode: "fail" } };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  mkdirSync(path.join(qaDir, "scripts"), { recursive: true });
  const script = (title) => `import { flow, step, env, expect } from "../lib/qa.mjs";
export default flow("${title}", async ({ page }) => {
  await step("1. Open help", async () => { await page.goto(env.url("/help")); await expect(page.getByRole("heading", { name: "Help centre" })).toBeVisible(); });
}, { timeout: "1m" });
`;
  writeFileSync(path.join(qaDir, "flows", "help.md"), "---\nid: help\ntitle: Help\n---\n## Steps\n1. Open help\n");
  writeFileSync(path.join(qaDir, "scripts", "help.flow.mjs"), script("Help"));
  writeFileSync(path.join(qaDir, "flows", "help-slow-ok.md"), "---\nid: help-slow-ok\ntitle: Help, slow is fine\nbudgets:\n  lcpMs: 8000   # known slow\n---\n## Steps\n1. Open help\n");
  writeFileSync(path.join(qaDir, "scripts", "help-slow-ok.flow.mjs"), script("Help, slow is fine"));
  assert.equal(qa("stamp", "--all").status, 0);

  const run = qa("run");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /GATE FAILED {2}2 passed, 0 failed, 0 skipped · 1 budget breach \(fail: fails the gate\)/);
  const dir = path.join(qaDir, "reports", readlinkSync(path.join(qaDir, "reports", "latest")));
  const r = JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8"));
  assert.deepEqual(r.run.budgets.lcpMs, { max: 2500, mode: "fail" });
  const byId = Object.fromEntries(r.flows.map((f) => [f.id, f]));
  const lcp = (f) => f.budgets.find((b) => b.name === "lcpMs");
  assert.equal(lcp(byId.help).breached, true);
  assert.equal(lcp(byId.help).step, 1);
  assert.ok(lcp(byId.help).actual > 2500);
  assert.deepEqual([lcp(byId["help-slow-ok"]).max, lcp(byId["help-slow-ok"]).breached], [8000, false]);
  assert.deepEqual(r.gate.checks.budgets, { mode: "fail", count: 1, failing: 1, failed: true });
  assert.match(readFileSync(path.join(dir, "summary.md"), "utf8"), /- help: LCP \d+ ms > 2500 ms \(fail: fails the gate\), worst at step 1 "1\. Open help"/);
});
