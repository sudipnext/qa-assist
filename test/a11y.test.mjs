// Accessibility checks (axe-core after every step) and the browser.trace switch.
//   - runtime under the harness, against the fixture app with and without the planted a11y bugs
//   - the gate: checks.a11y warn / fail / off (buildRunOutputs, no browser)
//   - the CLI end to end: qa.config.json checks + browser.trace reach the harness
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRunOutputs, flowA11y } from "../src/collect.mjs";
import { checksEnv, playwrightChromium } from "../src/run.mjs";
import { findBrowser, loadChecks, loadConfig, UsageError } from "../src/util.mjs";
import "./helpers.mjs"; // its temp folder

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const HARNESS = path.join(ROOT, "src", "harness.mjs");
const SERVER = path.join(here, "fixtures", "app", "server.mjs");
const CLI = path.join(ROOT, "bin", "qagaze.mjs");
const BUGS = "unlabelled-input,missing-alt";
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
  tmp = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "qa-a11y-"));
  if (noBrowser) return;
  [buggy, clean] = await Promise.all([startApp(BUGS), startApp("")]);
});
after(() => {
  buggy?.proc.kill();
  clean?.proc.kill();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function runScript(name, base, env = {}) {
  const runDir = path.join(tmp, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  const r = spawnSync(process.execPath, [HARNESS, path.join(here, "fixtures", "pw", `${name}.mjs`)], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, QA_RUN_DIR: runDir, QA_FLOW_ID: name, QA_BASE_URL: base, QA_HEADED: "", QA_BROWSER_PATH, QA_A11Y: "", QA_A11Y_IMPACT: "", QA_TRACE: "", ...env },
  });
  const events = r.stdout.split("\n").filter((l) => l.startsWith("QA_EVENT ")).map((l) => JSON.parse(l.slice(9)));
  return { code: r.status, stderr: r.stderr, runDir, steps: events.filter((e) => e.type === "step"), end: events.find((e) => e.type === "flow-end") };
}

test("a11y: the planted bugs are found once per flow (label, image-alt); a11y: false and clean pages report none", { skip: noBrowser, timeout: 120_000 }, () => {
  const { code, stderr, steps, end, runDir } = runScript("a11y", buggy.base);
  assert.equal(code, 0, stderr);
  assert.equal(end.status, "passed", end.error);
  const ids = steps.map((s) => s.a11y?.map((v) => v.id));
  assert.deepEqual(ids, [["image-alt"], ["label"], [], undefined, []]);
  const [alt] = steps[0].a11y;
  assert.equal(alt.impact, "critical");
  assert.match(alt.help, /alternative text/i);
  assert.match(alt.helpUrl, /^https:\/\/dequeuniversity\.com\/rules\/axe\/.*image-alt/);
  assert.deepEqual(alt.targets, ["img"]);
  assert.equal(alt.nodes, 1);
  assert.deepEqual(steps[1].a11y[0].targets, ['input[name="phone"]']);
  assert.ok(steps.every((s) => s.a11yError === undefined), "axe ran on every step");
  assert.ok(existsSync(path.join(runDir, steps[0].screenshot)), "the step still has its screenshot");

  const ok = runScript("a11y", clean.base);
  assert.equal(ok.end.status, "passed", ok.end.error);
  assert.deepEqual(ok.steps.map((s) => s.a11y), [[], [], [], undefined, []], "the clean site has no violations at serious and up");
});

test("a11y: QA_A11Y=off runs nothing; QA_A11Y_IMPACT filters by level", { skip: noBrowser, timeout: 120_000 }, () => {
  const off = runScript("a11y", buggy.base, { QA_A11Y: "off" });
  assert.equal(off.end.status, "passed", off.end.error);
  assert.ok(off.steps.every((s) => !("a11y" in s) && !("a11yError" in s)), "no a11y with checks off");
  // Both planted bugs are critical: still found at the critical level.
  const crit = runScript("a11y", buggy.base, { QA_A11Y_IMPACT: "critical" });
  assert.deepEqual(crit.steps.map((s) => s.a11y?.map((v) => v.id)), [["image-alt"], ["label"], [], undefined, []]);
});

// ---------------------------------------------------------------- gate (no browser)

const step = (index, a11y) => ({ type: "step", index, name: `${index}. step`, status: "passed", ms: 5, ...(a11y ? { a11y } : {}) });
const v = (id, impact, targets) => ({ id, impact, help: `${id} help`, helpUrl: `https://dequeuniversity.com/rules/axe/4.14/${id}`, nodes: targets.length, targets });
function flowResult(id, events) {
  return { id, title: id, tags: [], spec: null, script: `scripts/${id}.flow.mjs`, scriptState: "ok", specSteps: [], status: "passed", ms: 20, events, artifacts: [], harness: null };
}
function outputs(mode, flows) {
  const runDir = mkdtempSync(path.join(tmp, "gate-"));
  const run = { id: "r1", startedAt: new Date().toISOString(), repo: "x", durationMs: 100, tool: "0.6.0", engine: "playwright", checks: { a11y: mode, a11yImpact: "serious" } };
  const out = buildRunOutputs({ runDir, run, flows, notRun: [] });
  return { out, runDir, read: (f) => readFileSync(path.join(runDir, f), "utf8") };
}
const sample = () => [
  flowResult("contact", [step(1, [v("label", "critical", ['input[name="phone"]'])]), step(2, []), step(3, [v("label", "critical", ["#fax"]), v("color-contrast", "serious", [".muted"])])]),
  flowResult("home", [step(1, [])]),
];

test("gate: checks.a11y warn counts and lists, fail fails the gate, off counts nothing", () => {
  const warn = outputs("warn", sample());
  assert.equal(warn.out.gate.status, "passed");
  assert.equal(warn.out.gate.a11y, 2, "label + color-contrast in contact (one per rule per flow)");
  assert.deepEqual(warn.out.gate.checks.a11y, { mode: "warn", count: 2, rules: 2, failed: false });
  const contact = warn.out.flows[0];
  assert.deepEqual(contact.a11y.map((x) => [x.id, x.step, x.steps, x.nodes, x.targets]), [
    ["label", 1, [1, 3], 2, ['input[name="phone"]', "#fax"]],
    ["color-contrast", 3, [3], 1, [".muted"]],
  ]);
  assert.deepEqual(warn.out.flows[1].a11y, []);
  assert.deepEqual(contact.steps[1].a11y, []);
  assert.deepEqual(warn.out.a11y.map((x) => [x.id, x.count, x.where]), [["label", 2, ["contact#1"]], ["color-contrast", 1, ["contact#3"]]]);
  assert.match(warn.read("summary.md"), /Gate: PASSED\*\*: 2 passed, 0 failed, 0 skipped · 2 accessibility rules broken \(warn\)/);
  assert.match(warn.read("summary.md"), /## Accessibility \(warn: listed, the gate ignores them; impact serious and up\)/);
  assert.match(warn.read("summary.md"), /- contact: 2 rules broken: label \(critical, step 1\), color-contrast \(serious, step 3\)/);
  assert.match(warn.read("summary.md"), /- home: none/);
  const review = warn.read("review.md");
  assert.match(review, /### contact #1 1\. step: passed[\s\S]*- accessibility \(1, new in this step; judge them, category `accessibility`\):\n {2}- label \(critical, 1 element\): label help · `input\[name="phone"\]` · https:\/\/dequeuniversity/);
  assert.match(review, /They don't fail the gate\./);
  const html = warn.read("report.html");
  assert.match(html, /Accessibility \(warn\): 2 rules broken/);
  assert.match(html, /<a href="https:\/\/dequeuniversity\.com\/rules\/axe\/4\.14\/label" rel="noopener noreferrer">label<\/a>/);
  assert.match(html, /Accessibility: no violations at impact serious and up/);

  const fail = outputs("fail", sample());
  assert.equal(fail.out.gate.status, "failed");
  assert.equal(fail.out.gate.failed, 0, "no flow failed: the a11y check failed the gate");
  assert.deepEqual(fail.out.gate.checks.a11y, { mode: "fail", count: 2, rules: 2, failed: true });
  assert.match(fail.read("summary.md"), /Gate: FAILED\*\*: .* · 2 accessibility rules broken \(fail: fails the gate\)/);
  assert.match(fail.read("report.html"), /gate red · a11y/);

  // fail mode with nothing found: the gate stays green.
  assert.equal(outputs("fail", [flowResult("home", [step(1, [])])]).out.gate.status, "passed");

  const off = outputs("off", [flowResult("home", [step(1)])]);
  assert.equal(off.out.gate.status, "passed");
  assert.deepEqual(off.out.gate.checks.a11y, { mode: "off", count: 0, rules: 0, failed: false });
  assert.doesNotMatch(off.read("summary.md"), /a11y|Accessibility/);
});

test("gate: a step the check couldn't look at is counted, and fails the gate in fail mode", () => {
  const flows = () => [flowResult("home", [step(1, []), { ...step(2, []), a11yError: "accessibility check failed: axe took over 15s" }])];
  const fail = outputs("fail", flows());
  assert.equal(fail.out.gate.status, "failed");
  assert.deepEqual(fail.out.gate.checks.a11y, { mode: "fail", count: 0, rules: 0, unchecked: 1, failed: true });
  assert.match(fail.read("summary.md"), / · 0 accessibility rules broken, 1 step not checked \(fail: fails the gate\)/);
  assert.match(fail.read("summary.md"), /- home: none found; 1 of 2 steps not checked/);
  assert.match(fail.read("review.md"), /0 accessibility rules broken, 1 step not checked/);
  assert.match(fail.read("report.html"), /no violations at impact serious and up · <span class="t-warn">1 of 2 steps not checked<\/span>/);
  assert.equal(outputs("warn", flows()).out.gate.status, "passed");
});

test("flowA11y: each rule once, first step, highest impact", () => {
  const steps = [{ index: 2, a11y: [v("x", "serious", ["a"])] }, { index: 4, a11y: [v("x", "critical", ["b"])] }, { index: 5 }];
  assert.deepEqual(flowA11y(steps), [{ id: "x", impact: "critical", help: "x help", helpUrl: v("x", "", []).helpUrl, step: 2, steps: [2, 4], nodes: 2, targets: ["a", "b"] }]);
});

test("config: checks and browser.trace defaults, validation and harness env", () => {
  assert.deepEqual(loadChecks(undefined), { a11y: "warn", a11yImpact: "serious" });
  assert.deepEqual(loadChecks({ a11y: "fail", a11yImpact: "moderate" }), { a11y: "fail", a11yImpact: "moderate" });
  assert.throws(() => loadChecks({ a11y: "error" }), UsageError);
  assert.throws(() => loadChecks({ a11yImpact: "high" }), UsageError);
  const dir = mkdtempSync(path.join(tmp, "cfg-"));
  writeFileSync(path.join(dir, "qa.config.json"), "{}");
  const cfg = loadConfig(dir);
  assert.equal(cfg.browser.trace, "on-failure");
  assert.deepEqual(checksEnv(cfg), { QA_A11Y: "warn", QA_A11Y_IMPACT: "serious", QA_TRACE: "on-failure" });
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ browser: { trace: "off" }, checks: { a11y: "off" } }));
  assert.deepEqual(checksEnv(loadConfig(dir)), { QA_A11Y: "off", QA_A11Y_IMPACT: "serious", QA_TRACE: "off" });
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ browser: { trace: "always" } }));
  assert.throws(() => loadConfig(dir), /browser\.trace/);
  const tpl = JSON.parse(readFileSync(path.join(ROOT, "templates", "qagaze", "qa.config.json"), "utf8"));
  assert.deepEqual(tpl.checks, { a11y: "warn", a11yImpact: "serious" });
  assert.equal(tpl.browser.trace, "on-failure");
});

// ---------------------------------------------------------------- CLI

test("cli: checks.a11y fail fails the gate, warn doesn't; browser.trace off keeps no trace", { skip: noBrowser, timeout: 300_000 }, async () => {
  const port = await freePort();
  const repo = mkdtempSync(path.join(tmp, "repo-"));
  cpSync(SERVER, path.join(repo, "server.mjs"));
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } });
  assert.equal(qa("init", "--dir", repo).status, 0);
  const qaDir = path.join(repo, "qagaze");
  const cfgPath = path.join(qaDir, "qa.config.json");
  const base = JSON.parse(readFileSync(cfgPath, "utf8"));
  base.app = { ...base.app, baseUrl: `http://127.0.0.1:${port}`, start: `FIXTURE_BUGS=${BUGS} PORT=${port} PID_FILE=server.pid node server.mjs`, stop: "kill $(cat server.pid)", healthPath: "/healthz", startTimeoutSec: 20 };
  const config = (checks, trace) => writeFileSync(cfgPath, JSON.stringify({ ...base, checks, browser: { ...base.browser, trace } }));
  mkdirSync(path.join(qaDir, "scripts"), { recursive: true });
  writeFileSync(path.join(qaDir, "flows", "pages.md"), "---\nid: pages\ntitle: Pages\n---\n## Steps\n1. Open about\n2. Open contact\n");
  writeFileSync(path.join(qaDir, "scripts", "pages.flow.mjs"), `import { flow, step, env } from "../lib/qa.mjs";
export default flow("Pages", async ({ page }) => {
  await step("1. Open about", async () => { await page.goto(env.url("/about")); });
  await step("2. Open contact", async () => { await page.goto(env.url("/contact")); });
}, { timeout: "1m" });
`);
  writeFileSync(path.join(qaDir, "flows", "broken.md"), "---\nid: broken\ntitle: Broken\n---\n## Steps\n1. Look for a banner\n");
  writeFileSync(path.join(qaDir, "scripts", "broken.flow.mjs"), `import { flow, step, env, expect } from "../lib/qa.mjs";
export default flow("Broken", async ({ page }) => {
  await step("1. Look for a banner", async () => { await page.goto(env.url("/")); await expect(page.getByText("No such banner")).toBeVisible({ timeout: 300 }); });
}, { timeout: "1m" });
`);
  assert.equal(qa("stamp", "--all").status, 0);
  const latest = () => {
    const dir = path.join(qaDir, "reports", readlinkSync(path.join(qaDir, "reports", "latest")));
    return { dir, r: JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8")) };
  };

  // fail mode + trace off: the a11y violations fail the gate; the failed flow keeps no trace.
  config({ a11y: "fail", a11yImpact: "serious" }, "off");
  const run = qa("run");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /GATE FAILED .*· 2 accessibility rules broken \(fail: fails the gate\)/);
  const { dir, r } = latest();
  const byId = Object.fromEntries(r.flows.map((f) => [f.id, f]));
  assert.deepEqual(r.run.checks, { a11y: "fail", a11yImpact: "serious" });
  assert.equal(r.run.trace, "off");
  assert.deepEqual(byId.pages.a11y.map((x) => [x.id, x.step]), [["image-alt", 1], ["label", 2]]);
  assert.deepEqual(byId.broken.a11y, [], "the home page is clean");
  assert.equal(byId.pages.status, "passed");
  assert.equal(byId.broken.status, "failed");
  assert.deepEqual(r.gate.checks.a11y, { mode: "fail", count: 2, rules: 2, failed: true });
  assert.equal(byId.broken.traceZip, undefined, "trace off: results.json has no trace path");
  assert.ok(!existsSync(path.join(dir, "traces")), "trace off: no traces/ dir");
  assert.doesNotMatch(readFileSync(path.join(dir, "review.md"), "utf8"), /show-trace/);

  // warn mode, only the a11y flow: listed, gate green; trace back on (the default).
  config({ a11y: "warn" }, undefined);
  const warn = qa("run", "--only", "pages,broken");
  assert.equal(warn.status, 1, "broken still fails its assertion");
  const w = latest();
  assert.equal(w.r.gate.checks.a11y.failed, false);
  assert.equal(w.r.gate.a11y, 2);
  assert.equal(w.r.flows.find((f) => f.id === "broken").traceZip, "traces/broken.zip", "on-failure keeps the trace");
  const only = qa("run", "--only", "pages");
  assert.equal(only.status, 0, only.stdout + only.stderr);
  assert.match(only.stdout, /GATE PASSED .*· 2 accessibility rules broken \(warn\)/);
});
