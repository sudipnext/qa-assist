// The Playwright runtime (runtime/qa.mjs) under the harness (src/harness.mjs), with real Chromium,
// against the tiny fixture app. Asserts on the QA_EVENT lines and the files written to the run dir.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const HARNESS = path.join(ROOT, "src", "harness.mjs");
const PW = path.join(here, "fixtures", "pw");
const PORT = 4331; // e2e.test.mjs uses 4317; test files run in parallel
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = "correct-horse-battery";

let server;
let tmp;

before(async () => {
  tmp = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "qa-pw-"));
  server = spawn(process.execPath, [path.join(here, "fixtures", "app", "server.mjs")], { env: { ...process.env, PORT: String(PORT) }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("fixture app did not start");
});

after(() => {
  server?.kill();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** Run one fixture script under the harness; returns { code, events, runDir, stderr }. */
function runScript(name, env = {}) {
  const runDir = path.join(tmp, name);
  const r = spawnSync(process.execPath, [HARNESS, path.join(PW, `${name}.mjs`)], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      QA_RUN_DIR: runDir,
      QA_FLOW_ID: name,
      QA_BASE_URL: BASE,
      QA_HEADED: "",
      APP_USER: "qa@example.test",
      APP_PASSWORD: PASSWORD,
      ...env,
    },
  });
  const events = r.stdout
    .split("\n")
    .filter((l) => l.startsWith("QA_EVENT "))
    .map((l) => JSON.parse(l.slice(9)));
  return { code: r.status, events, runDir, stderr: r.stderr, stdout: r.stdout };
}

const steps = (events) => events.filter((e) => e.type === "step");
const end = (events) => events.find((e) => e.type === "flow-end");

test("passing flow: steps, screenshots, masked text, console + failed requests, api, artifact, download, upload", () => {
  const { code, events, runDir, stderr } = runScript("pass");
  assert.equal(code, 0, stderr);
  const start = events[0];
  assert.equal(start.type, "flow-start");
  assert.equal(start.runtime, "1.0.0");
  assert.equal(start.title, "Sign in and export");
  assert.deepEqual(start.viewport, { width: 1366, height: 900 });
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i));
  assert.ok(events.every((e) => e.flow === "pass"));

  const done = end(events);
  assert.equal(done.status, "passed", done.error);
  assert.equal(done.trace, undefined, "a passing flow keeps no trace");
  assert.ok(!existsSync(path.join(runDir, "traces")));

  const s = steps(events);
  assert.deepEqual(s.map((x) => x.status), ["passed", "passed", "passed", "passed", "passed", "passed"]);
  assert.equal(s[0].screenshot, "screens/pass/01-open-login.jpg");
  assert.equal(s[0].expect, "Email + password form");
  assert.equal(s[5].screenshot, "screens/pass/06-upload-a-file.jpg");
  for (const x of s) assert.ok(existsSync(path.join(runDir, x.screenshot)), x.screenshot);
  assert.equal(events.filter((e) => e.type === "step-start").length, 6);

  // The typed password is masked in the recorded page text.
  assert.match(s[1].text, /typed: \[MASKED\]/);
  assert.ok(!JSON.stringify(events).includes(PASSWORD), "password leaked into events");

  const snapEv = events.find((e) => e.type === "snap");
  assert.equal(snapEv.screenshot, "screens/pass/02-form-filled.jpg");
  assert.ok(existsSync(path.join(runDir, snapEv.screenshot)));

  // Dashboard: the planted 404 avatar and console error.
  assert.match(s[2].url, /\/dashboard$/);
  assert.equal(s[2].title, "Dashboard · Tinyapp");
  assert.ok(s[2].failedRequests.some((f) => f.status === 404 && f.url.endsWith("/api/avatar.png")));
  assert.ok(s[2].console.some((c) => c.type === "error" && /profile not loaded/.test(c.text)));

  const noteEv = events.find((e) => e.type === "note");
  assert.deepEqual([noteEv.text, noteEv.data, noteEv.index], ["export rows", { rows: 3 }, 4]);

  const [viaApi, viaDownload] = events.filter((e) => e.type === "artifact");
  assert.equal(viaApi.path, "artifacts/pass/export-api.csv");
  assert.equal(viaApi.url, `${BASE}/api/export.csv`, "query string dropped from the recorded URL");
  assert.equal(viaApi.status, 200);
  assert.equal(viaDownload.path, "artifacts/pass/export.csv");
  assert.equal(viaDownload.index, 5);
  for (const a of [viaApi, viaDownload]) {
    assert.equal(readFileSync(path.join(runDir, a.path), "utf8"), "day,task\nmon,plan\ntue,build\n");
    assert.equal(a.bytes, 28);
  }
  assert.ok(!JSON.stringify(events).includes("Cookie"), "no cookies handed to the runner");
  assert.equal(s[5].text, "hello.txt:13,hello.txt:13");
});

test("failing assertion: FAILED screenshot, flow failed, trace kept, later steps don't run", () => {
  const { code, events, runDir } = runScript("fail");
  assert.equal(code, 0);
  const s = steps(events);
  assert.deepEqual(s.map((x) => x.status), ["passed", "failed"]);
  assert.equal(s[1].screenshot, "screens/fail/02-expect-a-banner-that-isn-t-there-FAILED.jpg");
  assert.ok(existsSync(path.join(runDir, s[1].screenshot)));
  assert.match(s[1].error, /admin banner/);
  const done = end(events);
  assert.equal(done.status, "failed");
  assert.match(done.error, /^step 2 "expect a banner that isn't there": /);
  assert.equal(done.trace, "traces/fail.zip");
  assert.ok(existsSync(path.join(runDir, done.trace)));
  assert.ok(!events.some((e) => e.name === "never runs"));
});

test("soft step and expect.soft: steps fail, the flow carries on", () => {
  const { events } = runScript("soft");
  const s = steps(events);
  assert.deepEqual(s.map((x) => x.status), ["failed", "failed", "passed"]);
  assert.equal(s[0].screenshot, "screens/soft/01-soft-step-fails-FAILED.jpg");
  assert.match(s[1].error, /soft assertion: .*toHaveText/);
  assert.match(s[1].error, /soft assertion: .*toBe/);
  const done = end(events);
  assert.equal(done.status, "passed");
  assert.equal(done.trace, "traces/soft.zip", "a flow with failed steps keeps its trace");
});

test("--fail-fast: a failed soft step ends the flow", () => {
  const { events } = runScript("soft", { QA_FAIL_FAST: "1" });
  assert.deepEqual(steps(events).map((x) => x.status), ["failed"]);
  assert.equal(end(events).status, "failed");
});

test("step({ skip }) skips one step; env.require() of a missing key skips the flow", () => {
  const { events } = runScript("skip");
  const s = steps(events);
  assert.deepEqual(s.map((x) => [x.name, x.status]), [
    ["open home", "passed"],
    ["create the costly item", "skipped"],
    ["needs a key", "skipped"],
  ]);
  assert.equal(s[1].error, "reusing deck 42");
  assert.equal(s[1].screenshot, undefined);
  const done = end(events);
  assert.equal(done.status, "skipped");
  assert.equal(done.error, "QA_TEST_MISSING_KEY is not set in qa-assist/.env.qa");
  assert.equal(done.trace, undefined);
});

test("flow timeout ends a hanging step; a broken script is a failed flow, harness exits 0", () => {
  const t0 = Date.now();
  const hung = runScript("timeout");
  assert.equal(hung.code, 0);
  assert.ok(Date.now() - t0 < 15_000, "timed out promptly");
  const done = end(hung.events);
  assert.equal(done.status, "failed");
  assert.match(done.error, /flow timed out after 1500ms/);
  assert.equal(done.trace, "traces/timeout.zip");
  assert.equal(hung.events.filter((e) => e.type === "flow-end").length, 1);
  assert.ok(existsSync(path.join(hung.runDir, "screens/timeout/flow-error.png")));

  const broken = runScript("broken");
  assert.equal(broken.code, 0);
  assert.equal(broken.events.length, 1);
  assert.equal(broken.events[0].type, "flow-end");
  assert.equal(broken.events[0].status, "failed");
  assert.match(broken.events[0].error, /script failed to load/);
});

test("harness exits non-zero when Chromium can't launch", () => {
  const r = runScript("pass", { QA_BROWSER_PATH: path.join(tmp, "no-such-chrome") });
  assert.notEqual(r.code, 0);
  assert.equal(r.events.length, 0);
  assert.match(r.stderr, /could not launch Chromium/);
});
