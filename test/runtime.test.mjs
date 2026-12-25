// The Playwright runtime (runtime/qa.mjs) under the harness (src/harness.mjs), with real Chromium,
// against the tiny fixture app. Asserts on the QA_EVENT lines and the files written to the run dir.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser, shortError } from "../src/util.mjs";
import { atMost } from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const HARNESS = path.join(ROOT, "src", "harness.mjs");
// The harness takes the browser from the runner; without Playwright's own Chromium that's the installed Chrome.
const QA_BROWSER_PATH = (await playwrightChromium()) ? "" : (findBrowser({}) ?? "");
const PW = path.join(here, "fixtures", "pw");
/** A port nothing listens on, so several checkouts can test at the same time. */
const freePort = () => new Promise((resolve) => {
  const srv = createServer().listen(0, "127.0.0.1", () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = "correct-horse-battery";

let server;
before(async () => {
  server = spawn(process.execPath, [path.join(here, "fixtures", "app", "server.mjs")], { env: { ...process.env, PORT: String(PORT) }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("fixture app did not start");
});

after(() => server?.kill());

const turn = atMost(2); // browsers at a time
let runs = 0;
/** Run one fixture script under the harness; returns { code, events, runDir, stderr, ms }. */
const runScript = (name, env = {}) =>
  turn(async () => {
    const runDir = path.join(os.tmpdir(), `${name}-${++runs}`);
    const started = Date.now();
    const r = await new Promise((resolve) =>
      execFile(
        process.execPath,
        [HARNESS, path.join(PW, `${name}.mjs`)],
        {
          cwd: ROOT,
          timeout: 120_000,
          maxBuffer: 64 * 1024 * 1024,
          env: {
            ...process.env,
            QA_RUN_DIR: runDir,
            QA_FLOW_ID: name,
            QA_BASE_URL: BASE,
            QA_HEADED: "",
            QA_BROWSER_PATH,
            APP_USER: "qa@example.test",
            APP_PASSWORD: PASSWORD,
            ...env,
          },
        },
        (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }),
      ),
    );
    const events = r.stdout
      .split("\n")
      .filter((l) => l.startsWith("QA_EVENT "))
      .map((l) => JSON.parse(l.slice(9)));
    return { ...r, events, runDir, ms: Date.now() - started };
  });

const steps = (events) => events.filter((e) => e.type === "step");
const end = (events) => events.find((e) => e.type === "flow-end");

// The scripts have nothing to do with each other, so they run side by side.
describe("runtime", { concurrency: true }, () => {
  test("passing flow: steps, screenshots, masked text, console + failed requests, api, artifact, download, upload", async () => {
    const { code, events, runDir, stderr } = await runScript("pass");
    assert.equal(code, 0, stderr);
    const start = events[0];
    assert.equal(start.type, "flow-start");
    assert.equal(start.runtime, "1.1.0");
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
    assert.deepEqual(s[4].failedRequests, [], "a download isn't a failed request");
    assert.ok(s.every((x) => x.writes === undefined), "writes are for read-only runs");
  });

  test("failing assertion: FAILED screenshot, flow failed, trace kept, later steps don't run", async () => {
    const { code, events, runDir } = await runScript("fail");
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

  test("soft step and expect.soft: steps fail, the flow carries on", async () => {
    // Without axe-core too: every step has to say that its accessibility wasn't checked.
    const { events } = await runScript("soft", { NODE_OPTIONS: `--import=${pathToFileURL(path.join(PW, "no-axe.mjs"))}` });
    const s = steps(events);
    assert.deepEqual(s.map((x) => x.a11yError), Array(3).fill("accessibility check failed: axe-core isn't installed"));
    assert.deepEqual(s.map((x) => x.status), ["failed", "failed", "passed"]);
    assert.equal(s[0].screenshot, "screens/soft/01-soft-step-fails-FAILED.jpg");
    assert.match(s[1].error, /soft assertion: .*toHaveText/);
    assert.match(s[1].error, /soft assertion: .*toBe/);
    const done = end(events);
    assert.equal(done.status, "passed");
    assert.equal(done.trace, "traces/soft.zip", "a flow with failed steps keeps its trace");
  });

  test("--fail-fast: a failed soft step ends the flow", async () => {
    const { events } = await runScript("soft", { QA_FAIL_FAST: "1" });
    assert.deepEqual(steps(events).map((x) => x.status), ["failed"]);
    assert.equal(end(events).status, "failed");
  });

  test("step({ skip }) skips one step; env.require() of a missing key skips the flow", async () => {
    const { events } = await runScript("skip");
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
    assert.equal(done.error, "no value for QA_TEST_MISSING_KEY (qagaze/.env.qa, the shell or --env)");
    assert.equal(done.trace, undefined);
  });

  test("flow timeout ends a hanging step; a broken script is a failed flow, harness exits 0", async () => {
    const hung = await runScript("timeout");
    assert.equal(hung.code, 0);
    assert.ok(hung.ms < 15_000, "timed out promptly");
    const done = end(hung.events);
    assert.equal(done.status, "failed");
    assert.match(done.error, /flow timed out after 1500ms/);
    assert.equal(done.trace, "traces/timeout.zip");
    assert.equal(hung.events.filter((e) => e.type === "flow-end").length, 1);
    assert.ok(existsSync(path.join(hung.runDir, "screens/timeout/flow-error.png")));

    const broken = await runScript("broken");
    assert.equal(broken.code, 0);
    assert.equal(broken.events.length, 1);
    assert.equal(broken.events[0].type, "flow-end");
    assert.equal(broken.events[0].status, "failed");
    assert.equal(broken.events[0].error, "script failed to load: pw/broken.mjs:5: Unexpected token '}'");
    // The same for a file the script imports.
    const helper = await runScript("broken-helper");
    assert.equal(helper.events[0].error, "script failed to load: pw/files/broken-helper.mjs:2: Unexpected token ';'");
  });

  test("evidence: what a step records about its page", async () => {
    const { events, runDir, stderr } = await runScript("evidence", { QA_MODE: "read-only", QA_MASK_SELECTORS: ".private", QA_IGNORE_REQUESTS: JSON.stringify(["/analytics/", "/favicon.ico"]) });
    assert.equal(end(events).status, "passed", `${end(events).error} ${stderr}`);
    const by = Object.fromEntries(steps(events).map((x) => [x.name, x]));
    const paths = (list) => list?.map((q) => [q.status, q.method, q.url.replace(BASE, "")]);

    // Errors survive the 30-item cut, an ignored host counts nowhere, and a failed request isn't also a console error.
    assert.equal(by.noisy.console.length, 30);
    assert.equal(by.noisy.console[0].text, "REAL ERROR");
    assert.equal(by.noisy.console[0].url, `${BASE}/t/noisy`);
    assert.deepEqual(paths(by.noisy.failedRequests), [[500, "GET", "/t/orders?page=1"]]);
    assert.deepEqual(by.noisy.totals, { consoleErrors: 1, failedRequests: 1 });

    assert.deepEqual(by.leave.failedRequests, [], "a request cancelled by leaving the page didn't fail");

    assert.deepEqual(by.dialogs.dialogs, [
      { type: "alert", message: "Sorting is broken!", action: "dismissed" },
      { type: "confirm", message: "Delete it?", action: "left to the script" },
    ]);
    assert.equal(by.noisy.dialogs, undefined);

    const login = by["wrong password"];
    assert.deepEqual(paths(login.expectedRequests), [[401, "POST", "/t/login"]]);
    assert.deepEqual(paths(login.failedRequests), [[500, "GET", "/t/broken"]], "only the expected status is expected");
    assert.deepEqual(login.totals, { consoleErrors: 0, failedRequests: 1 });
    assert.deepEqual(login.writes, [{ method: "POST", url: `${BASE}/t/login` }]);
    assert.deepEqual(by.names.writes, [{ method: "DELETE", url: `${BASE}/t/none` }], "api calls too");

    assert.deepEqual(by.errors.console.map((m) => m.text), ["D: Network Error", "saving failed: D: Timeout", "plain"]);

    assert.deepEqual([by["image 1"], by["image 2"]].map((x) => x.a11y.map((v) => [v.id, v.targets])), [[["image-alt", ["img"]]], [["image-alt", ["img"]]]], "the same selector on two pages is two images");

    assert.match(by.mask.text, /^Log on\n+Continue on to your account\. 12 results for shoes\.\n/);
    assert.match(by.mask.text, /\[MASKED\]$/, "a secret shown in the page is still masked");

    // What is black in the screenshot isn't in the text or the title either; a short one only where it stands.
    assert.equal(by.masked.text, "[MASKED]\n\nBalance of [MASKED]: [MASKED]kg\n\n42 orders\n\n[MASKED]\tAny\t[MASKED]\n\n[MASKED]\n\nend");
    assert.equal(by.masked.title, "[MASKED] ([MASKED]): 420 orders");

    // Text in web components is recorded as well, and what is black in the screenshot isn't.
    assert.equal(by.parts.text, "Shop\nslotted\n\nplain\nCard of [MASKED], seat [MASKED]\nAPI key\n\n39 euros\n\n[MASKED]");
    assert.equal(by.slots.text, "17 items of A to ALL\n\nCVV [MASKED] of [MASKED] [MASKED], [MASKED]\n\nend\n\nSeat [MASKED] row [MASKED]\ntail\n\n[MASKED]\n\n[MASKED]");
    assert.match(by.many.text, /^start\n\n(Row \[MASKED\] \[MASKED\]\n\n){50}/, "a thousand masked components are no reason to call the page frozen");
    assert.equal(by.slots.title, "[MASKED] - Account");

    const gap = by["after the gap"];
    assert.deepEqual([gap.console.map((m) => m.text), paths(gap.failedRequests), gap.totals], [["between two steps"], [[500, "GET", "/t/broken"]], { consoleErrors: 1, failedRequests: 1 }]);
    assert.deepEqual(by.moves.totals, { consoleErrors: 0, failedRequests: 0 }, "and not once more after that");

    // The screenshot comes after the 1.4 s fade, and the endless and the 60 s animation don't hold it up.
    assert.match(by.moves.text, /open$/);
    assert.match(by.scrolls.text, /arrived/, "it waits for smooth scrolling too");

    const shots = events.filter((e) => e.type === "snap").map((e) => path.basename(e.screenshot));
    assert.deepEqual(shots, ["11-編集中.jpg", "13-確認.jpg", "13-मेनु.jpg", "13-menu.jpg", "13-menu-2.jpg", "13-names.jpg"]);
    assert.equal(by.names.screenshot, "screens/evidence/13-names-2.jpg", "a step doesn't overwrite a snap of the same name");
    for (const f of shots) assert.ok(existsSync(path.join(runDir, "screens/evidence", f)), f);
    assert.deepEqual(events.filter((e) => e.type === "artifact").map((e) => e.path), ["artifacts/evidence/報告.csv", "artifacts/evidence/報告-2.csv"]);

    assert.equal(by.leaves.text, "landed", "the evidence is of the page the step ends on, at rest");
    assert.deepEqual([by["leaves during axe"].a11yError, by["leaves during axe"].a11y], [undefined, []]);
  });

  test("a page that stops responding: the step keeps its error and ends the flow; replacePage() goes on without it", async () => {
    const { events, runDir, ms } = await runScript("frozen");
    assert.ok(ms < 25_000);
    const [replaced, next, froze, ...more] = steps(events);
    assert.deepEqual([replaced.status, replaced.frozen, replaced.error, replaced.screenshot, replaced.a11y], ["failed", true, "/about stopped responding", undefined, undefined]);
    assert.equal(replaced.url, `${BASE}/about`);
    assert.deepEqual([next.status, next.frozen, next.title], ["passed", undefined, "About · Tinyapp"]);
    assert.ok(next.console.some((m) => m.text === "from the new page"), "the new page is watched like the first");
    assert.deepEqual([froze.status, froze.frozen, froze.screenshot], ["failed", true, undefined]);
    assert.match(froze.error, /^the total\n[\s\S]*Received: 1\nthe page stopped responding/);
    assert.equal(more.length, 0, "a soft step ends the flow too: nothing works in a frozen page");
    assert.match(end(events).error, /^step 3 "freeze": the total/);
    assert.ok(existsSync(path.join(runDir, end(events).trace)));
  });

  test("error text: the received value, the diff, what was waited for and what was in the way", async () => {
    const { events } = await runScript("errors");
    const [value, strict, diff, missing, covered, long, masked, card, field] = steps(events).map((x) => x.error);
    assert.match(value, /^the page's heading\n.*toHaveText.*\nLocator: .*\nExpected: "Checkout"\nReceived: "Basket"\n/);
    assert.match(strict, /\nError: strict mode violation: .* resolved to 2 elements:/);
    assert.match(diff, /\n- {3}"c",\n\+ {3}"b",/);
    assert.equal(shortError(diff), `the list · Expected: "c", · Received: "b",`);
    assert.match(long, /\n\+ Array \[\]$/, "what was received comes after a long list too");
    assert.match(missing, /Timeout 200ms exceeded\.\nwaiting for getByRole\('button', \{ name: 'Refund' \}\)$/);
    assert.match(covered, /waiting for getByRole.*\n<span>cover<\/span> intercepts pointer events$/);
    assert.match(masked, /^the payer\n[\s\S]*\nReceived: +"Paid by \[MASKED\], seat 7, 42"\n[\s\S]*soft assertion: the seat\n[\s\S]*\nExpected: "42"\nReceived: "\[MASKED\]"\n/);
    assert.match(field, /\nExpected: "none"\nReceived: "\[MASKED\]"/);
    assert.match(card, /\nReceived: "\[MASKED\]"/);
    assert.ok(!/Jane|Doe|4111|2222/i.test(JSON.stringify(events)));
    assert.ok(steps(events).every((x) => !/Call log/.test(x.error)));
  });

  test("screenshot full: a tall page also a screen at a time, cut out of the picture without scrolling the page", async () => {
    const { events, runDir, stderr } = await runScript("tall");
    assert.equal(end(events).status, "passed", end(events).error ?? stderr);
    const [tall, two, usual, inside, covered, component] = steps(events);
    assert.deepEqual(tall.screens, { shown: 4, total: 4 });
    // The same for a page that scrolls inside an element, which has no picture of the whole.
    for (const s of [tall, inside, component]) {
      const snaps = events.filter((e) => e.type === "snap" && e.index === s.index);
      assert.deepEqual(snaps.map((x) => x.label), [1, 2, 3, 4].map((n) => `screen ${n} of 4`));
      assert.equal(new Set(snaps.map((x) => readFileSync(path.join(runDir, x.screenshot)).toString("base64"))).size, 4, "four different pictures");
    }
    assert.deepEqual(inside.screens, { shown: 4, total: 4 });
    assert.equal(covered.screens, undefined, "what lies under a dialog isn't scrolled");
    assert.ok(existsSync(path.join(runDir, tall.screenshot)), "the whole page in one image stays the step's screenshot");
    assert.equal(two.screens, undefined, "still readable in one image");
    assert.equal(usual.screens, undefined);
  });

  test("a slow page's screens stop at their time limit: none lands in the next step", async () => {
    const { events } = await runScript("busy", { QA_SCREENS_TIMEOUT: "3000" });
    const [slow, next] = steps(events);
    const snaps = events.filter((e) => e.type === "snap");
    assert.ok(slow.screens.shown < 6, JSON.stringify(slow.screens));
    assert.equal(slow.screens.total, 7);
    assert.equal(snaps.length, slow.screens.shown - 1);
    assert.ok(snaps.every((e) => e.index === 1 && e.seq < slow.seq), "all of them before the step's end");
    assert.equal(next.status, "passed");
  });

  test("a single-page app that starts out empty is waited for; a page that stays empty only once", async () => {
    const { events } = await runScript("late", { QA_A11Y: "off" });
    const took = (i) => events.find((e) => e.type === "step" && e.index === i).t - events.find((e) => e.type === "step-start" && e.index === i).t;
    assert.equal(steps(events)[0].text, "Loaded");
    assert.equal(steps(events)[1].text, "");
    assert.ok(took(2) >= 2000 && took(3) < 1900, `${took(2)} ms, ${took(3)} ms`);
  });

  test("an error outside the flow's own promise: the flow fails with that error and its place", async () => {
    const { events } = await runScript("uncaught");
    assert.equal(end(events).status, "failed");
    assert.match(end(events).error, /^uncaught error: pw\/uncaught\.mjs:5: .*already handled/);
  });

  test("Chrome's empty page and its error page get no accessibility check and no vitals", async () => {
    const { events } = await runScript("blank");
    for (const s of steps(events)) assert.deepEqual([s.status, s.a11y, s.a11yError, s.vitals], ["failed", undefined, undefined, undefined], s.url);
    assert.deepEqual(steps(events).map((s) => s.url.split(":")[0]), ["about", "chrome-error"]);
  });

  test("harness exits non-zero when Chromium can't launch", async () => {
    const r = await runScript("pass", { QA_BROWSER_PATH: path.join(os.tmpdir(), "no-such-chrome") });
    assert.notEqual(r.code, 0);
    assert.equal(r.events.length, 0);
    assert.match(r.stderr, /could not launch Chromium/);
  });
});
