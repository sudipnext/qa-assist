// End to end: init a throwaway repo around test/fixtures/app, add the fixture flows/scripts, run,
// judge, report. Needs k6 and a Chromium browser; skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, which } from "../src/util.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qa-assist.mjs");
const ready = which("k6") && findBrowser({});

test("init → run → judge → report", { skip: !ready && "k6 or Chrome not installed", timeout: 300_000 }, () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "qa-assist-e2e-"));
  cpSync(path.join(here, "fixtures", "app", "server.mjs"), path.join(repo, "server.mjs"));
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } });

  assert.equal(qa("init", "--dir", repo).status, 0);
  const cfgPath = path.join(repo, "qa-assist", "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app = { ...cfg.app, baseUrl: "http://127.0.0.1:4317", start: "PID_FILE=server.pid node server.mjs", stop: "kill $(cat server.pid)", healthPath: "/healthz", startTimeoutSec: 20 };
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
  for (const f of r.flows) for (const s of f.steps) assert.ok(existsSync(path.join(runDir, s.screenshot)), s.screenshot);
  assert.ok(existsSync(path.join(runDir, "artifacts", "login", "export.csv")));
  assert.ok(r.network.some((n) => n.url.endsWith("/api/avatar.png") && n.status === 404));
  assert.ok(!r.network.some((n) => n.url.includes("favicon")));
  assert.ok(r.console.some((m) => m.text.includes("profile not loaded")));
  const all = spawnSync("grep", ["-rl", "correct-horse-battery", runDir], { encoding: "utf8" });
  assert.equal(all.stdout.trim(), "", "password leaked into the run dir");

  writeFileSync(path.join(runDir, "judgments.json"), JSON.stringify({
    judgedBy: "test", verdict: "fail", summary: "Settings is missing.",
    steps: r.flows.flatMap((f) => f.steps.map((s) => ({ flow: f.id, step: s.index, verdict: s.status === "failed" ? "fail" : "ok" }))),
    findings: [{ severity: "major", category: "product-bug", source: "check", title: "Settings 404", flow: "settings", step: 2, evidence: [byId.settings.steps[1].screenshot] }],
  }));
  const rep = qa("report", runDir);
  assert.equal(rep.status, 0, rep.stdout);
  const html = readFileSync(path.join(runDir, "report.html"), "utf8");
  assert.ok(html.includes("Settings 404") && html.includes(">Fail<"));
});
