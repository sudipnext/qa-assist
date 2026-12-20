// End to end: init a throwaway repo around test/fixtures/app, add the fixture flows/scripts, run,
// judge, report. Needs a Chromium browser (Playwright's, or a system Chrome); skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { playwrightChromium } from "../src/run.mjs";
import { readZip } from "../src/scrub.mjs";
import { findBrowser } from "../src/util.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qa-assist.mjs");
const ready = (await playwrightChromium()) || findBrowser({});

/** A free TCP port, so parallel suites (other worktrees) don't fight over a fixed one. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

test("init → run → judge → report", { skip: !ready && "no Chromium installed", timeout: 300_000 }, async () => {
  const port = await freePort();
  const repo = mkdtempSync(path.join(os.tmpdir(), "qa-assist-e2e-"));
  cpSync(path.join(here, "fixtures", "app", "server.mjs"), path.join(repo, "server.mjs"));
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } });

  assert.equal(qa("init", "--dir", repo).status, 0);
  const cfgPath = path.join(repo, "qa-assist", "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app = { ...cfg.app, baseUrl: `http://127.0.0.1:${port}`, start: `PORT=${port} PID_FILE=server.pid node server.mjs`, stop: "kill $(cat server.pid)", healthPath: "/healthz", startTimeoutSec: 20 };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  writeFileSync(path.join(repo, "qa-assist", ".env.qa"), "QA_USER=qa@example.test\nQA_PASSWORD=correct-horse-battery\n");
  cpSync(path.join(here, "fixtures", "repo"), path.join(repo, "qa-assist"), { recursive: true });
  assert.equal(qa("stamp", "--all").status, 0);
  const listed = qa("flows");
  assert.deepEqual(listed.stdout.trim().split("\n").map((l) => l.split(/\s+/)[0]), ["login", "relogin", "settings", "after-settings", "smoke"]);
  assert.match(listed.stdout, /relogin .*after login · restart before · timeout 2m/);

  const run = qa("run");
  assert.equal(run.status, 1, run.stdout + run.stderr); // settings is meant to fail
  const runDir = path.join(repo, "qa-assist", "reports", readlinkSync(path.join(repo, "qa-assist", "reports", "latest")));
  const r = JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8"));
  const byId = Object.fromEntries(r.flows.map((f) => [f.id, f]));
  assert.equal(r.run.flags.headed, false); // browser.headed defaults to false
  assert.match(r.run.engine, /^playwright \d+\.\d+\.\d+$/);
  assert.equal(byId.smoke.status, "passed");
  assert.equal(byId.login.status, "passed");
  assert.equal(byId.settings.status, "failed");
  // End-to-end chains: run order follows `after`, a failed dependency skips, restart: before restarts.
  assert.deepEqual(r.flows.map((f) => f.id), ["login", "relogin", "settings", "after-settings", "smoke"]);
  assert.equal(byId["after-settings"].status, "skipped");
  assert.equal(byId["after-settings"].error, "after settings failed");
  assert.equal(byId.relogin.status, "passed");
  assert.equal(r.run.restarts.length, 1);
  assert.equal(r.run.restarts[0].how, "app.stop + app.start");
  assert.match(readFileSync(path.join(runDir, "summary.md"), "utf8"), /restarted app before relogin \(\d+s\)/);
  assert.equal(byId.login.steps.length, 4);
  // Spec traceability: each numbered spec step beside its script step, result and screenshot.
  assert.deepEqual(byId.settings.trace.map((t) => [t.spec, t.step, t.status]), [[1, 1, "passed"], [2, 2, "failed"]]);
  assert.equal(byId.login.trace[2].screenshot, byId.login.steps[2].screenshot);
  assert.match(readFileSync(path.join(runDir, "summary.md"), "utf8"), /\| 2\. Open \/settings \| #2 2\. Open settings \| failed \| `screens\/settings\/02-/);
  assert.match(readFileSync(path.join(runDir, "review.md"), "utf8"), /- \[ \] matches spec step 3: Open Export and download the CSV/);
  for (const f of r.flows) for (const s of f.steps) assert.ok(existsSync(path.join(runDir, s.screenshot)), s.screenshot);
  // A failed flow keeps its Playwright trace; results, review.md and report.html point at it.
  assert.equal(byId.settings.traceZip, "traces/settings.zip");
  assert.ok(existsSync(path.join(runDir, byId.settings.traceZip)));
  assert.equal(byId.login.traceZip, undefined, "a passing flow keeps no trace");
  assert.match(readFileSync(path.join(runDir, "review.md"), "utf8"), /npx playwright show-trace traces\/settings\.zip/);
  assert.ok(existsSync(path.join(runDir, "logs", "settings.log")));
  // The trace recorded the typed password (fill) and the login form post; the runner redacted both.
  const traceText = readZip(readFileSync(path.join(runDir, byId.settings.traceZip))).map((e) => e.data.toString("latin1")).join("\n");
  assert.ok(traceText.includes("[REDACTED]"), "the trace was scrubbed");
  assert.ok(!traceText.includes("correct-horse-battery"), "password leaked into the trace");
  // Live watch: one stdout line per finished step, events in live.jsonl, cheap JPEG step screenshots.
  assert.match(run.stdout, /✓ 01 1\. Sign in \d+\.\ds/);
  assert.match(run.stdout, /✗ 02 2\. Open settings \d+\.\ds {2}expect\(locator\)\.toBeVisible\(\) failed/);
  const live = readFileSync(path.join(runDir, "live.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const t of ["run-start", "flow-run", "flow-start", "step-start", "step-end", "flow-end", "flow-result", "run-end"]) assert.ok(live.some((e) => e.type === t), t);
  assert.ok(!JSON.stringify(live).includes("Cookie"), "artifact cookies leaked into live.jsonl");
  const shot = byId.login.steps[0].screenshot;
  assert.match(shot, /^screens\/login\/01-.*\.jpg$/);
  assert.deepEqual([...readFileSync(path.join(runDir, shot)).subarray(0, 2)], [0xff, 0xd8]);
  assert.match(readFileSync(path.join(runDir, "live.md"), "utf8"), /finished · gate failed/);
  assert.equal(qa("watch", "latest").status, 0);
  assert.ok(existsSync(path.join(runDir, "artifacts", "login", "export.csv")));
  assert.deepEqual(byId.login.artifacts.map((a) => [a.name, a.path, a.status]), [["export.csv", "artifacts/login/export.csv", 200]]);
  assert.ok(r.network.some((n) => n.url.endsWith("/api/avatar.png") && n.status === 404));
  assert.ok(!r.network.some((n) => n.url.includes("favicon")));
  assert.ok(r.console.some((m) => m.text.includes("profile not loaded")));
  const all = spawnSync("grep", ["-rl", "correct-horse-battery", runDir], { encoding: "utf8" });
  assert.equal(all.stdout.trim(), "", "password leaked into the run dir");

  writeFileSync(path.join(runDir, "judgments.json"), JSON.stringify({
    judgedBy: "test", verdict: "fail", summary: "Settings is missing.",
    steps: r.flows.flatMap((f) => f.steps.map((s) => ({ flow: f.id, step: s.index, verdict: s.status === "failed" ? "fail" : "ok", matches_spec: "yes", spec_reason: "the screen shows what the spec step asks for" }))),
    findings: [{ severity: "major", category: "product-bug", source: "check", title: "Settings 404", flow: "settings", step: 2, evidence: [byId.settings.steps[1].screenshot] }],
  }));
  const rep = qa("report", runDir);
  assert.equal(rep.status, 0, rep.stdout);
  const html = readFileSync(path.join(runDir, "report.html"), "utf8");
  assert.ok(html.includes("Settings 404") && html.includes(">Fail<"));
  assert.ok(html.includes('<a href="traces/settings.zip">'), "report links the trace");
  assert.match(html, /qa-assist [\d.]+ · playwright \d/);
  assert.ok(html.includes("spec 3: Open Export and download the CSV") && html.includes("matches spec"));
  // Bug ledger: the finding is a new bug in qa-assist/knowledge/bugs (committed, not gitignored).
  assert.match(rep.stdout, /bug ledger: 1 new · 0 recurring · 0 regressed · 0 fixed since last run/);
  const ledger = JSON.parse(readFileSync(path.join(runDir, "ledger.json"), "utf8"));
  const bugFile = path.join(repo, "qa-assist", ledger.findings[0].file);
  assert.match(readFileSync(bugFile, "utf8"), /^---\nid: "?[0-9a-f]{12}"?\ntitle: "Settings 404"\nstatus: open\n/);
  assert.match(qa("bugs", "--status", "open").stdout, /open +major +Settings 404 \(settings\)/);

  // --fail-fast: a failed soft step ends the flow; without it the flow carries on.
  writeFileSync(path.join(repo, "qa-assist", "flows", "soft.md"), "---\nid: soft\ntitle: Soft step\n---\n## Steps\n1. a soft check fails\n2. open home\n");
  writeFileSync(path.join(repo, "qa-assist", "scripts", "soft.flow.mjs"), `import { flow, step, env } from "../lib/qa.mjs";
export default flow("Soft step", async ({ page }) => {
  await step("1. soft check", async () => { throw new Error("soft failure"); }, { soft: true, screenshot: false });
  await step("2. open home", async () => { await page.goto(env.url("/")); });
}, { timeout: "1m" });
`);
  assert.equal(qa("stamp", "soft").status, 0);
  const steps = (...flags) => {
    const res = qa("run", "--only", "soft", ...flags);
    assert.ok(res.status === 0 || res.status === 1, res.stdout + res.stderr);
    const dir = path.join(repo, "qa-assist", "reports", readlinkSync(path.join(repo, "qa-assist", "reports", "latest")));
    return JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8")).flows[0].steps.map((s) => `${s.index}:${s.status}`);
  };
  assert.deepEqual(steps(), ["1:failed", "2:passed"]);
  assert.deepEqual(steps("--fail-fast"), ["1:failed"]);

  // Build-only reuse switch: --env reaches the script's env; step({ skip }) records one step as skipped and the flow goes on.
  writeFileSync(path.join(repo, "qa-assist", "flows", "reuse.md"), "---\nid: reuse\ntitle: Reuse switch\n---\n## Steps\n1. make the costly item\n2. open home\n");
  writeFileSync(path.join(repo, "qa-assist", "scripts", "reuse.flow.mjs"), `import { flow, step, env, note } from "../lib/qa.mjs";
const REUSE = env.get("QA_REUSE_ITEM", "");
export default flow("Reuse switch", async ({ page }) => {
  await step("1. make the costly item", async () => { throw new Error("ran although reused"); }, { skip: REUSE && "reusing item " + REUSE, screenshot: false });
  await step("2. open home", async () => { note("item=" + REUSE + " size=" + env.get("ITEM_SIZE")); await page.goto(env.url("/")); });
}, { timeout: "1m" });
`);
  assert.equal(qa("stamp", "reuse").status, 0);
  const reuse = qa("run", "--only", "reuse", "--env", "QA_REUSE_ITEM=abc", "--env", "ITEM_SIZE=3");
  assert.equal(reuse.status, 0, reuse.stdout + reuse.stderr);
  assert.match(reuse.stdout, /– 01 1\. make the costly item 0\.0s {2}skipped: reusing item abc/);
  const reuseDir = path.join(repo, "qa-assist", "reports", readlinkSync(path.join(repo, "qa-assist", "reports", "latest")));
  const rr = JSON.parse(readFileSync(path.join(reuseDir, "results.json"), "utf8"));
  assert.equal(rr.flows[0].status, "passed");
  assert.deepEqual(rr.flows[0].steps.map((s) => `${s.index}:${s.status}`), ["1:skipped", "2:passed"]);
  assert.equal(rr.flows[0].steps[0].error, "reusing item abc");
  assert.ok(JSON.stringify(rr.flows[0].steps[1]).includes("item=abc size=3"), "--env values reach the script");
  assert.equal(rr.run.reuse, true);
  assert.equal(rr.run.frozen, false);
  // Without the switch the creating step runs (and here fails).
  assert.equal(qa("run", "--only", "reuse").status, 1);
});
