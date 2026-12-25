// Live watch with real flow scripts under the Playwright harness, slowed down with page.waitForTimeout:
// events reach live.jsonl while the flow still runs, `watch` exit codes, `stop` marks a flow stopped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pidAlive } from "../src/live.mjs";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser } from "../src/util.mjs";
import "./helpers.mjs"; // its temp folder

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qagaze.mjs");
const posix = process.platform !== "win32";
const noBrowser = !((await playwrightChromium()) || findBrowser({})) && "no Chromium installed";
const skip = (!posix && "posix only") || noBrowser;

/**
 * A real flow script from a small plan:
 *   steps    [{ name, delay = 100 }]  step "N. name" waits `delay` ms in the page (the spec lists the same steps)
 *   note     text for a note event ($QA_PASSWORD is replaced with the real value, to test scrubbing)
 *   hold     file to wait for before the flow ends
 *   hang     true: never end (until stopped)
 *   browser  file to write the pid of the flow's Chromium into
 *   echo     env names to report back as a note `env NAME=value` (checks --env reaches the script)
 */
const specList = (plan) => (plan.steps ?? []).map((st, i) => `${i + 1}. ${st.name}\n`).join("");

function flowScript(id, plan) {
  return `import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { flow, step, note, env } from "../lib/qa.mjs";
const plan = ${JSON.stringify(plan)};
export default flow(${JSON.stringify(id)}, async ({ page }) => {
  // The browser is a child of the harness (this process), in its process group.
  if (plan.browser) writeFileSync(plan.browser, execFileSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" }).split("\\n")[0]);
  note(\`fail-fast=\${env.get("QA_FAIL_FAST", "0")}\`);
  for (const k of plan.echo ?? []) note(\`env \${k}=\${env.get(k, "")}\`);
  if (plan.note) note(plan.note.replace("$QA_PASSWORD", env.get("QA_PASSWORD", "")));
${(plan.steps ?? []).map((st, i) => `  await step(${JSON.stringify(`${i + 1}. ${st.name}`)}, async () => {\n    await page.waitForTimeout(${st.delay ?? 100});\n  });\n`).join("")}  if (plan.hang) for (;;) await page.waitForTimeout(1000);
  if (plan.hold) while (!existsSync(plan.hold)) await page.waitForTimeout(50);
});
`;
}

function cli(repo, args) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: repo,
    env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" },
  });
  const p = { child, out: "" };
  child.stdout.on("data", (d) => (p.out += d));
  child.stderr.on("data", (d) => (p.out += d));
  p.done = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  return p;
}
const run = async (repo, ...args) => {
  const p = cli(repo, args);
  const code = await p.done;
  return { code, out: p.out };
};

async function waitFor(fn, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const events = (runDir) => read(path.join(runDir, "live.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l));

async function setup(flows) {
  const server = http.createServer((q, s) => s.end("ok")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const repo = mkdtempSync(path.join(os.tmpdir(), "qagaze-live-"));
  assert.equal(await (await cli(repo, ["init", "--dir", repo])).done, 0);
  const qaDir = path.join(repo, "qagaze");
  const cfgPath = path.join(qaDir, "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app = { ...cfg.app, baseUrl: `http://127.0.0.1:${server.address().port}`, healthPath: "/", start: "" };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  writeFileSync(path.join(qaDir, ".env.qa"), "QA_USER=qa@example.test\nQA_PASSWORD=correct-horse-battery\n");
  mkdirSync(path.join(qaDir, "scripts"), { recursive: true });
  for (const [id, { after = [], ...plan }] of Object.entries(flows)) {
    writeFileSync(path.join(qaDir, "flows", `${id}.md`), `---\nid: ${id}\ntitle: ${id}\nafter: [${after.join(", ")}]\n---\n## Steps\n${specList(plan)}`);
    writeFileSync(path.join(qaDir, "scripts", `${id}.flow.mjs`), flowScript(id, plan));
  }
  assert.equal((await run(repo, "stamp", "--all")).code, 0);
  const latest = () => {
    try {
      return path.join(qaDir, "reports", readlinkSync(path.join(qaDir, "reports", "latest")));
    } catch {
      return null;
    }
  };
  return { repo, qaDir, latest, close: () => server.close() };
}

test("watch latest --follow right after starting a run waits for it instead of showing the run before", { skip: !posix && "posix only", timeout: 30_000 }, async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "qagaze-watch-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const reports = path.join(repo, "qagaze", "reports");
  mkdirSync(reports, { recursive: true });
  writeFileSync(path.join(repo, "qagaze", "qa.config.json"), "{}");
  const makeRun = (id, lines, pid) => {
    const dir = path.join(reports, "runs", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "live.jsonl"), lines.map((l) => JSON.stringify(l) + "\n").join(""));
    writeFileSync(path.join(dir, "live.md"), `# Live: ${id}\n`);
    if (pid) writeFileSync(path.join(dir, "runner.pid"), String(pid));
    rmSync(path.join(reports, "latest"), { force: true });
    symlinkSync(path.join("runs", id), path.join(reports, "latest"));
    return dir;
  };
  const gate = { status: "passed", passed: 1, failed: 0, skipped: 0 };
  const old = makeRun("20261224-100000-old", [{ type: "run-end", status: "finished", gate }]);
  const watch = cli(repo, ["watch", "latest", "--follow"]);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(watch.out, "", "still waiting");
  const dir = makeRun("20261224-100100-new", [], process.pid);
  await waitFor(() => watch.out.includes("following"), "watch to find the new run");
  appendFileSync(path.join(dir, "live.jsonl"), `${JSON.stringify({ type: "run-end", status: "finished", gate })}\n`);
  assert.equal(await watch.done, 0, watch.out);
  assert.match(watch.out, /^# Live: 20261224-100100-new/);
  assert.ok(!watch.out.includes("-old"));

  // A run dir given by name doesn't wait.
  const t0 = Date.now();
  assert.equal((await run(repo, "watch", old, "--follow")).code, 0);
  assert.ok(Date.now() - t0 < 4000);

  // With results.json there the run still goes on (its files are being redacted), until its runner is gone.
  const runner = spawn("sleep", ["30"]);
  const last = makeRun("20261224-100200-last", [], runner.pid);
  writeFileSync(path.join(last, "results.json"), "{}");
  const end = cli(repo, ["watch", last, "--follow"]);
  await waitFor(() => end.out.includes("following"), "watch to follow it");
  runner.kill();
  assert.equal(await end.done, 0, end.out);
  assert.match(end.out, /run finished/);
});

test("live: steps reach live.jsonl, live.md and stdout while the flow runs; watch exit codes", { skip, timeout: 90_000 }, async () => {
  const hold = path.join(os.tmpdir(), `qagaze-hold-${process.pid}-${Date.now()}`);
  const t = await setup({ slow: { steps: [{ name: "open", delay: 150 }, { name: "save", delay: 150 }], note: "password is $QA_PASSWORD", hold } });
  try {
    const r = cli(t.repo, ["run", "--skip-start", "--fail-fast"]);
    const runDir = await waitFor(() => {
      const d = t.latest();
      return d && events(d).filter((e) => e.type === "step-end").length === 2 && d;
    }, "two step-end events");
    // The harness is still running (waiting for `hold`), and results.json doesn't exist yet.
    const running = JSON.parse(read(path.join(runDir, "flow.pid")));
    assert.equal(running.flow, "slow");
    assert.ok(pidAlive(running.pid));
    assert.ok(!existsSync(path.join(runDir, "results.json")));
    await waitFor(() => r.out.includes("✓ 2. save"), "stdout step line");
    assert.match(r.out, /▶ slow\n {2}✓ 1\. open \d+\.\ds\n {2}✓ 2\. save/);
    const ev = events(runDir);
    assert.deepEqual(ev.filter((e) => e.type.startsWith("step")).map((e) => `${e.type}:${e.index}`), ["step-start:1", "step-end:1", "step-start:2", "step-end:2"]);
    assert.ok(ev.some((e) => e.type === "note" && e.text === "fail-fast=1"), "--fail-fast reaches the script as QA_FAIL_FAST=1");
    const raw = read(path.join(runDir, "live.jsonl"));
    assert.ok(!raw.includes("correct-horse-battery"), "secret in live.jsonl");
    assert.ok(raw.includes("password is [REDACTED]"));
    const md = read(path.join(runDir, "live.md"));
    assert.match(md, /Status: \*\*running\*\*/);
    assert.match(md, /Flow: slow \(1\/1\)/);
    assert.match(md, /Step: 2\. save passed/);
    assert.ok(md.includes(`Newest screenshot: ${path.join(runDir, "screens/slow/02-2-save.jpg")}`));

    const still = await run(t.repo, "watch", "latest");
    assert.equal(still.code, 1, still.out);
    assert.match(still.out, /still running/);

    const follow = cli(t.repo, ["watch", "latest", "--follow"]);
    await waitFor(() => follow.out.includes("following"), "watch --follow to start");
    writeFileSync(hold, "");
    assert.equal(await r.done, 0, r.out);
    assert.equal(await follow.done, 0, follow.out);
    assert.match(follow.out, /passed slow/);
    assert.match(follow.out, /GATE PASSED {2}1 passed/);
    assert.equal((await run(t.repo, "watch", runDir)).code, 0);
    assert.match(read(path.join(runDir, "live.md")), /finished · gate passed/);
    for (const f of ["flow.pid", "runner.pid", "stop.json"]) assert.ok(!existsSync(path.join(runDir, f)), f);
    const results = JSON.parse(read(path.join(runDir, "results.json")));
    assert.equal(results.run.flags.failFast, true);
  } finally {
    t.close();
  }
});

test("stop: the running flow is stopped (not failed), its dependents skipped, its browser gone", { skip, timeout: 90_000 }, async () => {
  const browserPid = path.join(os.tmpdir(), `qagaze-browser-${process.pid}-${Date.now()}`);
  const t = await setup({
    hang: { steps: [{ name: "one", delay: 50 }], hang: true, browser: browserPid },
    dep: { after: ["hang"], steps: [{ name: "x" }] },
    other: { steps: [{ name: "y" }] },
  });
  try {
    const r = cli(t.repo, ["run", "--skip-start"]);
    const runDir = await waitFor(() => {
      const d = t.latest();
      return d && events(d).some((e) => e.type === "step-end" && e.flow === "hang") && existsSync(browserPid) && d;
    }, "hang's first step");
    const browser = Number(read(browserPid));
    assert.ok(pidAlive(browser));

    const stop = await run(t.repo, "stop", "latest");
    assert.equal(stop.code, 0, stop.out);
    assert.match(stop.out, /stopped hang/);
    assert.equal(await r.done, 1, r.out);
    assert.match(r.out, /STOPPED hang/);
    assert.match(r.out, /GATE STOPPED {2}1 passed, 0 failed, 1 skipped, 1 stopped/);
    await waitFor(() => !pidAlive(browser), "the browser process to exit", 5000);

    const results = JSON.parse(read(path.join(runDir, "results.json")));
    const byId = Object.fromEntries(results.flows.map((f) => [f.id, f]));
    assert.equal(byId.hang.status, "stopped");
    assert.match(byId.hang.error, /stopped by qagaze stop/);
    assert.equal(byId.hang.steps.length, 1);
    assert.equal(byId.dep.status, "skipped");
    assert.equal(byId.dep.error, "after hang was stopped");
    assert.equal(byId.other.status, "passed");
    assert.equal(results.gate.status, "stopped");
    assert.equal(results.gate.stopped, 1);
    assert.match(read(path.join(runDir, "summary.md")), /\| hang \| stopped \|/);
    assert.ok(events(runDir).some((e) => e.type === "flow-result" && e.flow === "hang" && e.status === "stopped"));

    assert.equal((await run(t.repo, "stop", "latest")).code, 1); // nothing running any more
    assert.equal((await run(t.repo, "watch", "latest")).code, 0);
  } finally {
    t.close();
  }
});

test("frozen scripts: a QA run skips unbuilt flows (never refuses); --strict fails the gate; one --only flow still runs; timings", { skip, timeout: 120_000 }, async () => {
  const t = await setup({ a: { steps: [{ name: "one" }] }, b: { steps: [{ name: "two" }] } });
  try {
    appendFileSync(path.join(t.qaDir, "flows", "b.md"), "\nchanged after the stamp\n"); // b: stale
    writeFileSync(path.join(t.qaDir, "flows", "c.md"), "---\nid: c\n---\n## Steps\n1. x\n"); // c: missing-script
    writeFileSync(path.join(t.qaDir, "flows", "d.md"), "---\nid: d\n---\n## Steps\n1. x\n"); // d: unstamped
    writeFileSync(path.join(t.qaDir, "scripts", "d.flow.mjs"), flowScript("d", { steps: [{ name: "x" }] }));
    assert.match((await run(t.repo, "flows")).out, /d\s+unstamped/);

    // A QA run goes ahead with the built flows and skips the rest; exit 0 since nothing really failed.
    const qa = await run(t.repo, "run", "--skip-start");
    assert.equal(qa.code, 0, qa.out);
    assert.doesNotMatch(qa.out, /allow-unbuilt|refus/);
    assert.match(qa.out, /skip: b: spec changed, rebuild \(stale\)/);
    assert.match(qa.out, /skip: c: not built \(missing-script\)/);
    assert.match(qa.out, /GATE PASSED {2}1 passed, 0 failed, 3 skipped \(3 not built\)/);
    assert.match(qa.out, /\nNot built: b, c, d\. Say "build scripts" to build them\.\n$/);
    let r = JSON.parse(read(path.join(t.latest(), "results.json")));
    const byId = Object.fromEntries(r.flows.map((f) => [f.id, f]));
    assert.equal(byId.a.status, "passed");
    assert.deepEqual(["b", "c", "d"].map((id) => [byId[id].status, byId[id].error]), [
      ["skipped", "spec changed, rebuild"],
      ["skipped", "not built"],
      ["skipped", "not built"],
    ]);
    assert.equal(byId.c.script, null);
    assert.deepEqual(r.run.notBuilt, ["b", "c", "d"]);
    assert.deepEqual(r.gate, { ...r.gate, status: "passed", unbuilt: 3, strict: false });
    assert.equal(r.run.frozen, true, "skipped unbuilt flows don't make a run unfrozen");
    const qaSummary = read(path.join(t.latest(), "summary.md"));
    assert.match(qaSummary, /Not built: b, c, d\. Say "build scripts" to build them\.\n$/);
    assert.ok(read(path.join(t.latest(), "report.html")).includes("Not built: b, c, d. Say &quot;build scripts&quot; to build them."));
    const rep = await run(t.repo, "report");
    assert.equal(rep.code, 0, rep.out);
    assert.match(rep.out, /Not built: b, c, d\. Say "build scripts" to build them\.\n$/);
    assert.doesNotMatch(rep.out, /frozen/);
    assert.equal((await run(t.repo, "run", "--skip-start", "--only", "a,b")).code, 0, "several --only ids is a QA run: b skipped, not refused");

    // --strict (CI): unbuilt flows fail the gate.
    const strict = await run(t.repo, "run", "--skip-start", "--strict");
    assert.equal(strict.code, 1, strict.out);
    assert.match(strict.out, /GATE FAILED {2}1 passed, 0 failed, 3 skipped \(3 not built, --strict: fails the gate\)/);
    r = JSON.parse(read(path.join(t.latest(), "results.json")));
    assert.equal(r.gate.status, "failed");
    assert.equal(r.run.flags.strict, true);

    // Build iteration: one flow, whatever its state, with no error.
    const one = await run(t.repo, "run", "--skip-start", "--only", "b");
    assert.equal(one.code, 0, one.out);
    assert.doesNotMatch(one.out, /Not built/);
    r = JSON.parse(read(path.join(t.latest(), "results.json")));
    assert.equal(r.flows[0].status, "passed");
    assert.equal(r.run.frozen, false);
    assert.deepEqual(r.run.unbuilt, [{ id: "b", state: "stale", skipped: false }]);
    assert.deepEqual(r.run.notBuilt, []);
    assert.match((await run(t.repo, "report")).out, /warning: not a frozen run: ran scripts that aren't built: b \(stale\)/);
    assert.equal((await run(t.repo, "run", "--skip-start", "--only", "d")).code, 0, "an unstamped script runs alone too");

    // Built again: a frozen run, with the script hashes and wall-clock times.
    rmSync(path.join(t.qaDir, "flows", "c.md"));
    rmSync(path.join(t.qaDir, "flows", "d.md"));
    rmSync(path.join(t.qaDir, "scripts", "d.flow.mjs"));
    assert.equal((await run(t.repo, "stamp", "b")).code, 0);
    const full = await run(t.repo, "run", "--skip-start");
    assert.equal(full.code, 0, full.out);
    assert.match(full.out, /time: {4}\d+\.\ds total · app start \d+\.\ds · a \d+\.\ds · b \d+\.\ds/);
    r = JSON.parse(read(path.join(t.latest(), "results.json")));
    assert.equal(r.run.frozen, true);
    assert.deepEqual(r.run.changedDuringRun, []);
    assert.match(r.run.scripts.a.script.hash, /^[0-9a-f]{12}$/);
    assert.equal(r.run.scripts.a.script.file, path.join("scripts", "a.flow.mjs"));
    assert.equal(r.run.scripts.b.spec.file, path.join("flows", "b.md"));
    assert.ok(r.run.timing.totalMs >= r.run.timing.flows.reduce((n, f) => n + f.ms, 0));
    assert.deepEqual(r.run.timing.flows.map((f) => f.id), ["a", "b"]);
    for (const f of r.run.timing.flows) assert.ok(f.ms > 0, f.id);
    const summary = read(path.join(t.latest(), "summary.md"));
    assert.match(summary, /- Time \(wall clock\): \d+\.\ds total · app start/);
    assert.match(summary, /- Frozen: every flow that ran used its saved, built script/);
    const html = read(path.join(t.latest(), "report.html"));
    assert.match(html, /Time \(wall clock\): \d+\.\ds total/);
    assert.ok(html.includes("frozen scripts"));
    assert.doesNotMatch((await run(t.repo, "report")).out, /frozen|changed during/);
  } finally {
    t.close();
  }
});

test("--env: passed to the script and recorded; secret-looking and reserved keys refused; QA_REUSE_* only for one --only flow, never frozen", { skip, timeout: 90_000 }, async () => {
  const t = await setup({ a: { steps: [{ name: "one" }], echo: ["QA_REUSE_DECK", "DECK_SIZE"] }, b: { steps: [{ name: "two" }] } });
  try {
    const refused = async (args, re) => {
      const r = await run(t.repo, "run", "--skip-start", ...args);
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, re);
    };
    await refused(["--only", "a", "--env", "OPENAI_API_KEY=sk-123"], /--env OPENAI_API_KEY: looks like a secret.*\.env\.qa/);
    for (const k of ["ADMIN_PASSWORD", "GH_TOKEN", "CLIENT_SECRET"]) await refused(["--only", "a", "--env", `${k}=x`], /looks like a secret/);
    await refused(["--only", "a", "--env", "QA_RUN_DIR=/tmp"], /--env QA_RUN_DIR: names that start with QA_ are QAGaze's own.*like TEST_RUN_DIR/);
    await refused(["--only", "a", "--env", "QA_ROLE=admin"], /like TEST_ROLE/);
    await refused(["--only", "a", "--env", "no-equals"], /expected KEY=VALUE/);
    // A QA run (no --only, or several ids) never takes a reuse switch.
    await refused(["--env", "QA_REUSE_DECK=d1"], /--env QA_REUSE_DECK: a reuse switch is for building one flow \(--only <id>\)/);
    await refused(["--only", "a,b", "--env", "QA_REUSE_DECK=d1"], /a reuse switch is for building one flow/);
    assert.equal(t.latest(), null, "nothing ran");

    // Plain --env in a QA run: passed through, recorded, still frozen.
    let r = await run(t.repo, "run", "--skip-start", "--env", "DECK_SIZE=3");
    assert.equal(r.code, 0, r.out);
    let res = JSON.parse(read(path.join(t.latest(), "results.json")));
    assert.deepEqual(res.run.env, { DECK_SIZE: "3" });
    assert.equal(res.run.reuse, false);
    assert.equal(res.run.frozen, true);
    assert.ok(events(t.latest()).some((e) => e.type === "note" && e.text === "env DECK_SIZE=3"), "--env reaches the script");

    // Build run with a reuse switch: label everywhere, never frozen, values kept whole (commas, =).
    r = await run(t.repo, "run", "--skip-start", "--only", "a", "--env", "QA_REUSE_DECK=d1", "--env=DECK_SIZE=3,4=x");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /build run \(reused state\): QA_REUSE_DECK=d1; not a QA result/);
    assert.match(r.out, /build run \(reused state\): QA_REUSE_DECK=d1; the final recorded run goes without it/);
    const ev = events(t.latest());
    assert.ok(ev.some((e) => e.type === "note" && e.text === "env QA_REUSE_DECK=d1"));
    assert.ok(ev.some((e) => e.type === "note" && e.text === "env DECK_SIZE=3,4=x"));
    res = JSON.parse(read(path.join(t.latest(), "results.json")));
    assert.deepEqual(res.run.env, { QA_REUSE_DECK: "d1", DECK_SIZE: "3,4=x" });
    assert.equal(res.run.reuse, true);
    assert.equal(res.run.frozen, false);
    const summary = read(path.join(t.latest(), "summary.md"));
    assert.match(summary, /^# QAGaze build run \(reused state\) /);
    assert.match(summary, /- Env \(--env\): `QA_REUSE_DECK=d1` `DECK_SIZE=3,4=x`/);
    assert.match(summary, /\*\*Warning:\*\* build run \(reused state\): QA_REUSE_DECK=d1 skipped the steps that create it; not a QA result/);
    assert.doesNotMatch(summary, /- Frozen:/);
    const html = read(path.join(t.latest(), "report.html"));
    assert.ok(html.includes("<title>QAGaze build run (reused state): ") && html.includes("QA_REUSE_DECK=d1 skipped the steps"));
    const rep = await run(t.repo, "report");
    assert.match(rep.out, /warning: build run \(reused state\): QA_REUSE_DECK=d1/);
  } finally {
    t.close();
  }
});

test("frozen scripts: a script edited during the run marks it not frozen", { skip, timeout: 90_000 }, async () => {
  const hold = path.join(os.tmpdir(), `qagaze-hold-${process.pid}-${Date.now()}`);
  const t = await setup({ edit: { steps: [{ name: "one" }], hold }, other: { steps: [{ name: "two" }] } });
  try {
    const r = cli(t.repo, ["run", "--skip-start"]);
    await waitFor(() => {
      const d = t.latest();
      return d && events(d).some((e) => e.type === "step-end" && e.flow === "edit");
    }, "edit's first step");
    appendFileSync(path.join(t.qaDir, "scripts", "edit.flow.mjs"), "// fixed mid-run\n");
    writeFileSync(hold, "");
    assert.equal(await r.done, 0, r.out);
    assert.match(r.out, /warning: scripts changed during the run: scripts\/edit\.flow\.mjs/);
    const results = JSON.parse(read(path.join(t.latest(), "results.json")));
    assert.equal(results.run.frozen, false);
    assert.deepEqual(results.run.changedDuringRun, [path.join("scripts", "edit.flow.mjs")]);
    assert.deepEqual(results.run.unbuilt, []);
    assert.match(read(path.join(t.latest(), "summary.md")), /\*\*Warning:\*\* scripts changed during the run: scripts\/edit\.flow\.mjs/);
    assert.ok(read(path.join(t.latest(), "report.html")).includes("Scripts changed during the run"));
    const rep = await run(t.repo, "report");
    assert.match(rep.out, /warning: scripts changed during the run: scripts\/edit\.flow\.mjs/);
  } finally {
    t.close();
  }
});
