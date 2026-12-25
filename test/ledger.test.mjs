// Bug ledger: qagaze report records findings in qagaze/knowledge/bugs across runs. Uses hand-made
// run dirs (results.json + judgments.json), so it needs no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseBug } from "../src/knowledge.mjs";
import { FAVICON, MARK_SVG, TAGLINE } from "../src/brand.mjs";
import "./helpers.mjs"; // its temp folder

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qagaze.mjs");

const SETTINGS_ERR = (id) => `expected element to be visible after 10000ms: locator 'text=Settings' (request ${id})\n    at step (lib/qa.js:120)`;

function step(index, name, status, error) {
  return { index, name, specStep: index, status, ms: 100, error, screenshot: `screens/x/${index}.jpg`, console: [], failedRequests: [], snaps: [], notes: [] };
}

/** One run dir: flows is { id: "passed" | "failed" | "skipped" }, findings go into judgments.json. */
function makeRun(qa, n, { flows, findings, reuse = false, errId = "8f3a9c21-0b6e-4c55-9d2a-1f2e3d4c5b6a" }) {
  const id = `20261220-10000${n}-abc123${n}`;
  const runDir = path.join(qa, "reports", "runs", id);
  mkdirSync(path.join(runDir, "screens", "x"), { recursive: true });
  for (let i = 1; i <= 2; i++) writeFileSync(path.join(runDir, "screens", "x", `${i}.jpg`), "jpg");
  const shaped = Object.entries(flows).map(([fid, status]) => ({
    id: fid,
    title: fid,
    status,
    ms: 200,
    steps: status === "skipped" ? [] : status === "failed" ? [step(1, "1. Open home", "passed"), step(2, "2. Open settings", "failed", SETTINGS_ERR(errId))] : [step(1, "1. Open home", "passed"), step(2, "2. Look around", "passed")],
    trace: [],
  }));
  const failed = shaped.some((f) => f.status === "failed");
  const results = {
    schema: 1,
    run: { id, startedAt: `2026-12-20T10:00:0${n}.000Z`, repo: "demo", sha: `abc123${n}def4567890`, mode: "functional", tool: "test", frozen: !reuse, reuse, env: reuse ? { QA_REUSE_X: "1" } : {}, notBuilt: [] },
    gate: { status: failed ? "failed" : "passed", total: shaped.length, passed: shaped.filter((f) => f.status === "passed").length, failed: failed ? 1 : 0, skipped: shaped.filter((f) => f.status === "skipped").length, stopped: 0 },
    flows: shaped,
    notRun: [],
    network: [],
    console: [],
    diff: null,
  };
  writeFileSync(path.join(runDir, "results.json"), JSON.stringify(results));
  writeFileSync(path.join(runDir, "judgments.json"), JSON.stringify({
    judgedBy: "test",
    verdict: failed ? "fail" : findings.length ? "pass-with-issues" : "pass",
    summary: "Test run.",
    steps: shaped.flatMap((f) => f.steps.map((s) => ({ flow: f.id, step: s.index, verdict: s.status === "failed" ? "fail" : "ok", matches_spec: "yes", spec_reason: "as the spec says" }))),
    findings,
  }));
  return runDir;
}

const settingsBug = (title = "Settings 404") => ({ severity: "major", category: "product-bug", source: "check", title, flow: "settings", step: 2, evidence: ["screens/x/2.jpg"] });
const avatarBug = (q) => ({ severity: "minor", category: "visual", source: "agent", title: `Avatar is broken on /profile?id=${q}`, flow: "login", step: 1, evidence: ["screens/x/1.jpg"] });
const testBug = { severity: "minor", category: "test-bug", source: "agent", title: "Script clicks the wrong tab", flow: "smoke", step: 1 };

test("bug ledger: new → recurring → fixed → regressed; skipped flows don't fix; agent text survives", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "qagaze-ledger-"));
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  assert.equal(qa("init", "--dir", repo).status, 0);
  const qaDir = path.join(repo, "qagaze");
  const bugsDir = path.join(qaDir, "knowledge", "bugs");
  assert.ok(existsSync(path.join(bugsDir, ".gitkeep")), "init creates knowledge/bugs/.gitkeep");
  assert.doesNotMatch(readFileSync(path.join(qaDir, ".gitignore"), "utf8"), /knowledge/);
  const bugs = () => Object.fromEntries(readdirSync(bugsDir).filter((n) => n.endsWith(".md")).map((n) => { const b = parseBug(readFileSync(path.join(bugsDir, n), "utf8")); return [b.meta.title, b]; }));
  const report = (runDir) => {
    const r = qa("report", runDir);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return { out: r.stdout, ledger: JSON.parse(readFileSync(path.join(runDir, "ledger.json"), "utf8")), html: readFileSync(path.join(runDir, "report.html"), "utf8") };
  };

  // Run 1: two bugs are new; a test-bug finding isn't a ledger bug.
  const run1 = makeRun(qaDir, 1, { flows: { login: "passed", settings: "failed", smoke: "passed" }, findings: [settingsBug(), avatarBug(42), testBug] });
  let r = report(run1);
  assert.deepEqual(r.ledger.findings.map((x) => x?.status ?? null), ["new", "new", null]);
  assert.deepEqual(r.ledger.counts, { new: 2, recurring: 0, regressed: 0, fixed: 0 });
  assert.match(r.out, /bug ledger: 2 new · 0 recurring · 0 regressed · 0 fixed since last run/);
  let b = bugs();
  assert.deepEqual(Object.keys(b).sort(), ["Avatar is broken on /profile?id=42", "Settings 404"]);
  const settings = b["Settings 404"];
  assert.equal(settings.meta.id, r.ledger.findings[0].fingerprint);
  assert.equal(settings.meta.status, "open");
  assert.equal(settings.meta.seenCount, 1);
  assert.deepEqual(settings.meta.flows, ["settings"]);
  assert.equal(settings.meta.firstSeen.run, path.basename(run1));
  assert.equal(settings.meta.firstSeen.sha, "abc1231def45");
  assert.equal(settings.meta.fixedIn, null);
  assert.match(settings.body, new RegExp(`reports/runs/${path.basename(run1)}/screens/x/2.jpg`));
  assert.match(r.html, /pill accent"[^>]*>New</);
  // QAGaze branding: title, the mark (inline and as the favicon), the tagline in the footer.
  assert.match(r.html, /<title>QAGaze report: /);
  assert.ok(r.html.includes(`<span class="mark">${MARK_SVG}</span>QAGaze report: `), "mark next to the title");
  assert.ok(r.html.includes(`<link rel="icon" type="image/svg+xml" href="${FAVICON}">`), "favicon");
  assert.ok(r.html.includes(TAGLINE), "tagline");

  // The agent writes the repro and root cause in the body.
  const settingsFile = path.join(bugsDir, `${settings.meta.id}.md`);
  writeFileSync(settingsFile, readFileSync(settingsFile, "utf8").replace(/## Repro\n[^\n]*\n/, "## Repro\nOpen /settings as any user.\n").replace(/## Root cause\n[^\n]*\n/, "## Root cause\nThe route was removed in app/routes.ts.\n"));

  // Run 2: same bugs (reworded check title, another id in the error, another query) → recurring.
  const run2 = makeRun(qaDir, 2, { flows: { login: "passed", settings: "failed", smoke: "passed" }, findings: [settingsBug("Settings page returns 404"), avatarBug(77)], errId: "0d1c2b3a-4f5e-4a6b-8c7d-9e8f7a6b5c4d" });
  r = report(run2);
  assert.deepEqual(r.ledger.findings.map((x) => x.status), ["recurring", "recurring"]);
  b = bugs();
  assert.equal(b["Settings 404"].meta.seenCount, 2);
  assert.equal(b["Settings 404"].meta.lastSeen.run, path.basename(run2));
  assert.equal(b["Settings 404"].meta.firstSeen.run, path.basename(run1));
  assert.match(b["Settings 404"].body, /Open \/settings as any user\./);
  assert.match(b["Settings 404"].body, /The route was removed in app\/routes\.ts\./);
  assert.match(b["Settings 404"].body, new RegExp(`runs/${path.basename(run2)}/screens/x/2.jpg`), "evidence refreshed");
  assert.doesNotMatch(b["Settings 404"].body, new RegExp(path.basename(run1)), "old evidence replaced");
  assert.match(r.html, />Recurring ×2</);

  // Reporting the same run again (re-judged) counts it once.
  r = report(run2);
  assert.deepEqual(r.ledger.findings.map((x) => x.status), ["recurring", "recurring"]);
  assert.equal(bugs()["Settings 404"].meta.seenCount, 2);

  // Run 3: login passed without the avatar bug, but nobody said it's gone → still open, and the report asks.
  const run3 = makeRun(qaDir, 3, { flows: { login: "passed", settings: "skipped", smoke: "passed" }, findings: [] });
  const avatarId = b["Avatar is broken on /profile?id=42"].meta.id;
  r = report(run3);
  assert.deepEqual(r.ledger.counts, { new: 0, recurring: 0, regressed: 0, fixed: 0 });
  assert.equal(bugs()["Avatar is broken on /profile?id=42"].meta.status, "open");
  assert.match(r.out, new RegExp(`open bug ${avatarId} "Avatar is broken on /profile\\?id=42" \\(login\\) isn't in judgments.json`));
  // The agent looked: gone → fixed; settings was skipped → stays open.
  const j3 = path.join(run3, "judgments.json");
  writeFileSync(j3, JSON.stringify({ ...JSON.parse(readFileSync(j3, "utf8")), fixed: [avatarId, settings.meta.id] }));
  // An earlier ledger block in report.md is found and replaced, not duplicated.
  writeFileSync(path.join(run3, "report.md"), "# QA: demo: Pass\n\nAll good.\n\n<!-- qagaze:ledger (old) -->\n**Bug ledger:** stale\n<!-- /qagaze:ledger -->\n\nFull report: x/report.html\n");
  r = report(run3);
  assert.deepEqual(r.ledger.counts, { new: 0, recurring: 0, regressed: 0, fixed: 1 });
  assert.match(r.out, new RegExp(`fixed: ${settings.meta.id} "Settings 404" stays open: settings didn't run`));
  b = bugs();
  assert.equal(b["Avatar is broken on /profile?id=42"].meta.status, "fixed");
  assert.equal(b["Avatar is broken on /profile?id=42"].meta.fixedIn, path.basename(run3));
  assert.equal(b["Settings 404"].meta.status, "open", "a skipped flow fixes nothing");
  assert.match(r.html, /Fixed since last run/);
  const md = readFileSync(path.join(run3, "report.md"), "utf8");
  assert.match(md, /<!-- qagaze:ledger[\s\S]*\*\*Fixed since last run:\*\*\n- Avatar is broken on \/profile\?id=42 \(login\)[\s\S]*<!-- \/qagaze:ledger -->\n\nFull report:/);
  r = report(run3); // idempotent: one block, still fixed
  assert.equal(readFileSync(path.join(run3, "report.md"), "utf8").match(/<!-- qagaze:ledger/g).length, 1);
  assert.doesNotMatch(readFileSync(path.join(run3, "report.md"), "utf8"), /ledger \(old\)|stale/, "the old block is replaced");
  assert.equal(bugs()["Avatar is broken on /profile?id=42"].meta.status, "fixed");

  // Run 4: it comes back → regressed.
  const run4 = makeRun(qaDir, 4, { flows: { login: "passed", settings: "failed", smoke: "passed" }, findings: [settingsBug(), avatarBug(9)] });
  r = report(run4);
  assert.deepEqual(r.ledger.findings.map((x) => x.status), ["recurring", "regressed"]);
  b = bugs();
  assert.equal(b["Avatar is broken on /profile?id=42"].meta.status, "regressed");
  assert.equal(b["Avatar is broken on /profile?id=42"].meta.seenCount, 3);
  assert.match(r.html, /pill bad"[^>]*>Regressed</);

  // A build run (reused state) never touches the ledger.
  const before = JSON.stringify(bugs());
  const run5 = makeRun(qaDir, 5, { flows: { login: "passed" }, findings: [], reuse: true });
  const r5 = qa("report", run5);
  assert.equal(r5.status, 0, r5.stdout);
  assert.match(r5.stdout, /bug ledger \(knowledge\/bugs\) was not updated/);
  assert.equal(JSON.stringify(bugs()), before);

  // qagaze bugs: one line per bug, --status filter, --json.
  const all = qa("bugs");
  assert.equal(all.status, 0, all.stderr);
  const lines = all.stdout.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^[0-9a-f]{12} {2}regressed .*Avatar is broken/);
  assert.match(lines[1], /open .*major .*Settings 404 \(settings\) {2}seen 3× · last /);
  const open = qa("bugs", "--status", "open");
  assert.equal(open.stdout.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(qa("bugs", "--json").stdout).map((m) => m.status), ["regressed", "open"]);
  assert.equal(qa("bugs", "--status", "nope").status, 2);
});
