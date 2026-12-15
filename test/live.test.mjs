// Live watch with a fake k6 (test/fixtures/fake-k6/k6) that writes its JSON log slowly: events
// reach live.jsonl while k6 still runs, `watch` exit codes, `stop` marks a flow stopped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pidAlive } from "../src/live.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qa-assist.mjs");
const FAKE_K6 = path.join(here, "fixtures", "fake-k6");
const posix = process.platform !== "win32";

function cli(repo, args) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: repo,
    env: { ...process.env, PATH: `${FAKE_K6}${path.delimiter}${process.env.PATH}`, NO_COLOR: "1", QA_HEADED: "" },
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
  const repo = mkdtempSync(path.join(os.tmpdir(), "qa-assist-live-"));
  assert.equal(await (await cli(repo, ["init", "--dir", repo])).done, 0);
  const qaDir = path.join(repo, "qa-assist");
  const cfgPath = path.join(qaDir, "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app = { ...cfg.app, baseUrl: `http://127.0.0.1:${server.address().port}`, healthPath: "/", start: "" };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  writeFileSync(path.join(qaDir, ".env.qa"), "QA_USER=qa@example.test\nQA_PASSWORD=correct-horse-battery\n");
  mkdirSync(path.join(qaDir, "scripts"), { recursive: true });
  for (const [id, { after = [], ...plan }] of Object.entries(flows)) {
    writeFileSync(path.join(qaDir, "flows", `${id}.md`), `---\nid: ${id}\ntitle: ${id}\nafter: [${after.join(", ")}]\n---\n## Steps\n1. x\n`);
    writeFileSync(path.join(qaDir, "scripts", `${id}.k6.js`), `// FAKE ${JSON.stringify(plan)}\nexport default async function () { await step("1. x", async () => {}); }\n`);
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

test("live: steps reach live.jsonl, live.md and stdout while k6 runs; watch exit codes", { skip: !posix && "posix only", timeout: 60_000 }, async () => {
  const hold = path.join(os.tmpdir(), `qa-assist-hold-${process.pid}-${Date.now()}`);
  const t = await setup({ slow: { steps: [{ name: "open", delay: 150 }, { name: "save", delay: 150 }], note: "password is $QA_PASSWORD", hold } });
  try {
    const r = cli(t.repo, ["run", "--skip-start", "--fail-fast"]);
    const runDir = await waitFor(() => {
      const d = t.latest();
      return d && events(d).filter((e) => e.type === "step-end").length === 2 && d;
    }, "two step-end events");
    // k6 is still running (waiting for `hold`), and results.json doesn't exist yet.
    const k6 = JSON.parse(read(path.join(runDir, "k6.pid")));
    assert.equal(k6.flow, "slow");
    assert.ok(pidAlive(k6.pid));
    assert.ok(!existsSync(path.join(runDir, "results.json")));
    await waitFor(() => r.out.includes("✓ 02 save"), "stdout step line");
    assert.match(r.out, /▶ slow\n {2}✓ 01 open \d+\.\ds\n {2}✓ 02 save/);
    const ev = events(runDir);
    assert.deepEqual(ev.filter((e) => e.type.startsWith("step")).map((e) => `${e.type}:${e.index}`), ["step-start:1", "step-end:1", "step-start:2", "step-end:2"]);
    assert.ok(ev.some((e) => e.type === "note" && e.text === "fail-fast=1"), "--fail-fast reaches k6 as QA_FAIL_FAST=1");
    const raw = read(path.join(runDir, "live.jsonl"));
    assert.ok(!raw.includes("correct-horse-battery"), "secret in live.jsonl");
    assert.ok(raw.includes("password is [REDACTED]"));
    const md = read(path.join(runDir, "live.md"));
    assert.match(md, /Status: \*\*running\*\*/);
    assert.match(md, /Flow: slow \(1\/1\)/);
    assert.match(md, /Step: 02 save passed/);
    assert.ok(md.includes(`Newest screenshot: ${path.join(runDir, "screens/slow/02-save.jpg")}`));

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
    for (const f of ["k6.pid", "runner.pid", "stop.json"]) assert.ok(!existsSync(path.join(runDir, f)), f);
    const results = JSON.parse(read(path.join(runDir, "results.json")));
    assert.equal(results.run.flags.failFast, true);
  } finally {
    t.close();
  }
});

test("stop: the running flow is stopped (not failed), its dependents skipped, its browser gone", { skip: !posix && "posix only", timeout: 60_000 }, async () => {
  const browserPid = path.join(os.tmpdir(), `qa-assist-browser-${process.pid}-${Date.now()}`);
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
    assert.match(byId.hang.error, /stopped by qa-assist stop/);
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
