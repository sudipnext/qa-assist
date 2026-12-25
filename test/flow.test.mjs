// What the runner makes of a flow script's output (runFlow): a flow with a failed or unfinished step never counts as
// passed, and nothing a script prints or leaves behind can lose a step or take the run down.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { CLI, finding, judge, makeRepo, makeRun } from "./helpers.mjs";
import { pidAlive } from "../src/live.mjs";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser } from "../src/util.mjs";

const skip = (process.platform === "win32" && "posix only") || (!((await playwrightChromium()) || findBrowser({})) && "no Chromium installed");

const app = http.createServer((q, s) => s.end("ok")).listen(0, "127.0.0.1").unref();
await new Promise((r) => app.once("listening", r));
const baseUrl = `http://127.0.0.1:${app.address().port}`;

// Removed afterwards: one of the logs is 20 MB.
const repos = [];
after(() => repos.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tmpRepo = () => {
  const t = makeRepo("qagaze-flow-");
  repos.push(t.repo);
  return t;
};

/** A repo with one flow per entry: { id: { front, steps: ["1. Name"], body, opts } }, `body` being the flow's code. */
function setup(flows, { env = "", cfg = () => {} } = {}) {
  const t = tmpRepo();
  t.cfg((c) => void ((c.app = { ...c.app, baseUrl, start: "" }), (c.checks = { a11y: "off" }), cfg(c)));
  writeFileSync(path.join(t.qaDir, ".env.qa"), env);
  for (const [id, f] of Object.entries(flows)) {
    writeFileSync(path.join(t.qaDir, "flows", `${id}.md`), `---\nid: ${id}\n${f.front ?? ""}---\n## Steps\n${f.steps.join("\n")}\n`);
    writeFileSync(path.join(t.qaDir, "scripts", `${id}.flow.mjs`), `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { flow, step, note, env, expect, skip } from "../lib/qa.mjs";
const T = { screenshot: false };
export default flow(${JSON.stringify(id)}, async ({ page }) => {
${f.body}
}${f.opts ? `, ${JSON.stringify(f.opts)}` : ""});
`);
  }
  const stamped = t.qa("stamp", "--all");
  assert.equal(stamped.code, 0, stamped.out);
  const latest = () => path.join(t.qaDir, "reports", readlinkSync(path.join(t.qaDir, "reports", "latest")));
  const start = (args, extra = {}) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: t.repo, env: { ...process.env, NO_COLOR: "1", QA_HEADED: "", ...extra } });
    const p = { out: "" };
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (p.out += d));
    p.done = new Promise((r) => child.on("close", r));
    return p;
  };
  const run = async (...a) => {
    const p = start(...a);
    const code = await p.done;
    const dir = latest();
    const results = JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8"));
    return { code, out: p.out, dir, results, flows: Object.fromEntries(results.flows.map((f) => [f.id, f])) };
  };
  return { ...t, start, run, latest };
}
const states = (f) => f.steps.map((s) => s.status);

test("failed and unfinished steps fail the flow, the gate and the exit code; only a flow that broke off holds back the ones after it", { skip, timeout: 120_000 }, async () => {
  const t = setup({
    soft: {
      steps: ["1. Look", "2. Look again", "3. Go on"],
      body: `await step("1. Look", async () => { throw new Error("no luck"); }, { ...T, soft: true });
await step("2. Look again", async () => { expect.soft(1).toBe(2); }, T);
await step("3. Go on", async () => {}, T);`,
    },
    "soft-next": { front: "after: [soft]\n", steps: ["1. Next"], body: `await step("1. Next", async () => {}, T);` },
    "soft-skip": { steps: ["1. Look"], body: `await step("1. Look", async () => { throw new Error("no luck"); }, { ...T, soft: true });\nskip("no key");` },
    hard: { steps: ["1. Break"], body: `await step("1. Break", async () => { throw new Error("broken"); }, T);` },
    "hard-next": { front: "after: [hard]\n", steps: ["1. Next"], body: `await step("1. Next", async () => {}, T);` },
    "hard-next-2": { front: "after: [hard-next]\n", steps: ["1. Next"], body: `await step("1. Next", async () => {}, T);` },
    noawait: { steps: ["1. Open", "2. Saved"], body: `await step("1. Open", async () => {}, T);\nstep("2. Saved", async () => { await expect(page.getByText("Saved!")).toBeVisible(); }, T);` },
    hang: { front: "timeout: 2s\n", steps: ["1. Open", "2. Wait for the report"], body: `await step("1. Open", async () => {}, T);\nawait step("2. Wait for the report", async () => { await new Promise(() => {}); });` },
  });
  const r = await t.run(["run", "--skip-start"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /GATE FAILED {2}1 passed, 5 failed, 2 skipped/);
  const f = r.flows;

  assert.deepEqual([f.soft.status, states(f.soft)], ["failed", ["failed", "failed", "passed"]]);
  assert.match(f.soft.error, /^step 1 "1\. Look" \(and 1 more failed step: #2\): no luck/);
  assert.equal(f["soft-next"].status, "passed", "the soft flow got to its end");
  assert.equal(f["soft-skip"].status, "failed", "a skip() after a failure doesn't hide it");
  assert.equal(f.hard.status, "failed");
  assert.deepEqual([f["hard-next"].status, f["hard-next"].error], ["skipped", "after hard failed"]);
  assert.deepEqual([f["hard-next-2"].status, f["hard-next-2"].error], ["skipped", "after hard-next was skipped"]);

  assert.equal(f.noawait.status, "error");
  assert.match(f.noawait.error, /step 2 "2\. Saved" never finished: is `await` missing before step\(\)\?/);
  assert.deepEqual(states(f.noawait), ["passed", "failed"]);

  assert.equal(f.hang.status, "failed");
  assert.deepEqual(f.hang.steps.map((s) => [s.name, s.status]), [["1. Open", "passed"], ["2. Wait for the report", "failed"]]);
  assert.match(f.hang.steps[1].error, /didn't finish: flow timed out after 2s/);
  assert.ok(existsSync(path.join(r.dir, f.hang.steps[1].screenshot)), "the page it hung on");
  assert.deepEqual(f.hang.trace.map((x) => x.status), ["passed", "failed"], "not `not reached`");
  assert.match(r.out, /✗ 2\. Wait for the report/, "printed like any failed step");

  for (const verdict of ["pass", "pass-with-issues"]) {
    judge(r.dir, { judgedBy: "test", verdict, summary: "ok", findings: [], steps: r.results.flows.flatMap((x) => x.steps.map((s) => ({ flow: x.id, step: s.index, verdict: "ok", matches_spec: "yes", spec_reason: "yes" }))) });
    assert.notEqual(t.qa("report").code, 0, `${verdict} on a failed run`);
  }
});

test("a bug stays open while its flow has a failed step, also in a run from before soft failures failed the flow", () => {
  const t = tmpRepo();
  const report = (n, change) => {
    const { runDir } = makeRun(t.qaDir, n, { flows: { login: "failed" }, ...change });
    const file = path.join(runDir, "results.json");
    const r = JSON.parse(readFileSync(file, "utf8"));
    r.flows[0].status = "passed"; // as 0.6.0 recorded it: step 2 failed softly
    r.gate = { ...r.gate, status: "passed", passed: 1, failed: 0 };
    writeFileSync(file, JSON.stringify(r));
    const done = t.qa("report", runDir);
    return { ...done, runDir };
  };
  assert.equal(report(1, { findings: [finding("F1", "major", "Settings are gone", { source: "check", step: 2 })] }).code, 0);
  assert.equal(report(2, {}).code, 0, "same failure, finding left out");
  assert.equal(t.bugs()["Settings are gone"].status, "open");
  assert.notEqual(report(3, { verdict: "pass" }).code, 0, "no pass with a failed step");
});

test("what a script prints or leaves running doesn't lose steps, damage text, hang the run or fill its memory", { skip, timeout: 120_000 }, async () => {
  const t = setup(
    {
      dots: {
        front: "data: read\n",
        steps: ["1. Open", "2. Poll"],
        body: `await step("1. Open", async () => { note("漢字".repeat(60000)); }, T);
process.stdout.write(".");
await step("2. Poll", async () => { process.stdout.write("..."); }, T);
process.stdout.write("no newline");`,
      },
      env: { front: "data: read\n", steps: ["1. Read"], body: `await step("1. Read", async () => { note([env.get("EMPTY"), env.get("WHO"), env.get("QA_MODE"), env.get("QA_IGNORE_REQUESTS")].join(" ")); }, T);` },
      flood: { front: "data: read\n", steps: ["1. Print"], body: `await step("1. Print", async () => {}, T);\nconst s = "x".repeat(99999);\nfor (let i = 0; i < 230; i++) console.log(s);` }, // flow-end is the last thing the runner gets to read
      helper: { front: "data: read\n", steps: ["1. Serve"], body: `await step("1. Serve", async () => { const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); c.unref(); writeFileSync("helper.pid", String(c.pid)); }, T);` },
    },
    { env: "EMPTY=\nWHO=file\n", cfg: (c) => (c.ignoreRequests = ["/beacon"]) },
  );
  const r = await t.run(["run", "--skip-start", "--mode", "read-only"], { EMPTY: "from-the-shell", WHO: "shell" });
  assert.equal(r.code, 0, r.out);
  const { dots, env, flood, helper } = r.flows;

  assert.deepEqual([dots.status, states(dots)], ["passed", ["passed", "passed"]]);
  assert.equal(dots.steps[0].notes[0], "漢字".repeat(60000), "no character lost where the output was split");

  assert.equal(env.steps[0].notes[0], 'from-the-shell file read-only ["/beacon"]');
  assert.match(r.out, /note: WHO: set in the shell and in qagaze\/\.env\.qa; \.env\.qa wins/);

  const log = path.join(r.dir, "logs", "flood.log");
  assert.equal(flood.status, "passed");
  assert.ok(statSync(log).size < 20.1 * 1024 * 1024, `${statSync(log).size} bytes`);
  assert.match(readFileSync(log, "utf8").slice(-200), /\[runner\] output truncated at 20 MB\n\n--- harness exited 0 after \d+ ms ---\n$/);

  assert.equal(helper.status, "passed");
  assert.ok(helper.ms < 15_000, `${helper.ms} ms`);
  assert.match(readFileSync(path.join(r.dir, "logs", "helper.log"), "utf8"), /the script left a process running; ended it/);
  const pid = Number(readFileSync(path.join(t.qaDir, "scripts", "helper.pid"), "utf8"));
  for (let i = 0; pidAlive(pid) && i < 40; i++) await new Promise((res) => setTimeout(res, 50));
  assert.ok(!pidAlive(pid), "the leftover process is gone");
});

test("a flow's own `timeout` option can ask for more than the config, from the harness and the runner", { skip, timeout: 60_000 }, async () => {
  const t = setup({ long: { steps: ["1. Generate"], opts: { timeout: "5m" }, body: `await step("1. Generate", async () => { await new Promise((r) => setTimeout(r, 8000)); }, T);` } }, { cfg: (c) => (c.flowTimeout = "1s") });
  // The limits run 20 times as fast: with the config's 1s the harness gives up after 1.6 s, the runner after 6 s.
  const fast = path.join(t.repo, "fast.cjs");
  writeFileSync(fast, "const real = globalThis.setTimeout;\nglobalThis.setTimeout = (fn, ms, ...a) => real(fn, ms > 30_000 ? ms / 20 : ms, ...a);\n");
  const r = await t.run(["run", "--skip-start"], { NODE_OPTIONS: `--require=${fast}` });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.flows.long.status, "passed");
});

test("a flow that hits its time limit still gets to its `finally`", { skip, timeout: 60_000 }, async () => {
  const t = setup({ long: { steps: ["1. Wait"], opts: { timeout: "1s" }, body: `try { await step("1. Wait", async () => { await page.waitForTimeout(50_000); }, T); } finally { await new Promise((r) => setTimeout(r, 1500)); writeFileSync("cleaned", ""); }` } });
  const r = await t.run(["run"]);
  assert.match(r.flows.long.error, /timed out after 1s/);
  assert.ok(existsSync(path.join(t.qaDir, "scripts", "cleaned")));
});

test("stop --all while the app starts: no flow runs, and results.json says the run was stopped", { skip, timeout: 60_000 }, async () => {
  const t = setup({ a: { steps: ["1. Open"], body: `await step("1. Open", async () => {}, T);` } });
  const go = path.join(t.repo, "go");
  writeFileSync(path.join(t.repo, "app.mjs"), `import { existsSync } from "node:fs";
import http from "node:http";
const s = http.createServer((q, r) => r.end("ok"));
setInterval(() => existsSync(${JSON.stringify(go)}) && !s.listening && s.listen(Number(process.argv[2]), "127.0.0.1"), 50);
`);
  const srv = http.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  t.cfg((c) => void (c.app = { ...c.app, baseUrl: `http://127.0.0.1:${port}`, start: `node app.mjs ${port}`, healthUrl: undefined }));
  const p = t.start(["run"]);
  for (let i = 0; !/run dir: /.test(p.out); i++) {
    assert.ok(i < 200, p.out);
    await new Promise((r) => setTimeout(r, 50));
  }
  const stop = t.qa("stop", "latest", "--all");
  assert.equal(stop.code, 0, stop.out);
  writeFileSync(go, "");
  await p.done;
  const r = JSON.parse(readFileSync(path.join(t.latest(), "results.json"), "utf8"));
  assert.equal(r.run.stoppedAll, true);
  assert.deepEqual([r.flows[0].status, r.flows[0].error], ["skipped", "run stopped (qagaze stop --all)"]);
});
