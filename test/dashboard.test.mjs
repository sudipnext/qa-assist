// `qagaze dashboard` and `qagaze inbox`: who may talk to the server and what it hands out, what each
// action does, how the agent reads it, and the page itself in a browser (with axe-core).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import { stayFindable } from "../src/dashboard.mjs";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser } from "../src/util.mjs";
import { CLI, finding, judge, makeRepo, makeRun } from "./helpers.mjs";

const bundled = await playwrightChromium();
const system = findBrowser({});

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

/** Start `qagaze dashboard` in a repo: { url, base, cookie, request(), post(), stop() }. */
async function start(t, repo) {
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, "dashboard", "--port", String(port)], { cwd: repo, env: { ...process.env, NO_COLOR: "1" } });
  t.after(() => child.kill());
  let out = "";
  const url = await new Promise((resolve, reject) => {
    for (const s of [child.stdout, child.stderr])
      s.on("data", (d) => {
        out += d;
        const m = /dashboard: (http:\S+)/.exec(out);
        if (m) resolve(m[1]);
      });
    child.on("close", () => reject(new Error(`the dashboard ended: ${out}`)));
  });
  const u = new URL(url);
  const cookie = `qg_${u.port}=${u.searchParams.get("t")}`;
  /** Raw, so ".." and the Host header go out as written (fetch cleans both up). */
  const request = (p, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: u.port, path: p, method, headers: { cookie, ...headers } }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const post = async (body, headers = {}) => {
    const r = await request("/api/action", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { ...r, json: r.headers["content-type"].startsWith("application/json") ? JSON.parse(r.text) : null };
  };
  const ended = new Promise((resolve) => child.on("close", resolve));
  return { url, port: u.port, base: u.origin, cookie, request, post, child, ended };
}

const inbox = (qa, ...args) => qa("inbox", ...args).out;

test("dashboard: only this machine, only with the key; run files are sandboxed and stay in their folder", async (t) => {
  const { repo, qaDir, qa } = makeRepo("qagaze-dash-"); // no reports/ yet: it starts on a fresh repo
  const d = await start(t, repo);
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" } });
  const statePath = path.join(qaDir, "reports", "dashboard.json");
  if (process.platform !== "win32") assert.equal(statSync(statePath).mode & 0o777, 0o600, "the link is readable by this user only");

  const link = await d.request(new URL(d.url).pathname + new URL(d.url).search, { headers: { cookie: "" } });
  assert.equal(link.status, 303);
  assert.match(String(link.headers["set-cookie"]), /HttpOnly; SameSite=Strict/);
  for (const [what, p, headers, status] of [
    ["no cookie", "/", { cookie: "" }, 403],
    ["no cookie, api", "/api/state", { cookie: "" }, 403],
    ["wrong key", "/?t=nope", { cookie: "" }, 403],
    ["another host name (DNS rebinding)", "/api/state", { host: "evil.test" }, 421],
    ["with the cookie", "/", {}, 200],
    ["a run's report", `/runs/${id}/report.html`, {}, 404], // not built yet
    ["a run's screenshot", `/runs/${id}/screens/x/1.png`, {}, 200],
    ["..", `/runs/${id}/../../dashboard.json`, {}, 404],
    ["encoded ..", `/runs/${id}/..%2f..%2fdashboard.json`, {}, 404],
    [".. as the run", "/runs/%2e%2e/dashboard.json", {}, 404],
    ["a broken escape", "/runs/%zz", {}, 404],
    ["a folder", `/runs/${id}/screens`, {}, 404],
    ["run ..", "/api/run?id=..", {}, 404],
  ])
    assert.equal((await d.request(p, { headers })).status, status, what);
  symlinkSync(path.join(qaDir, "qa.config.json"), path.join(runDir, "link.json"));
  assert.equal((await d.request(`/runs/${id}/link.json`)).status, 404, "a link out of the run dir");

  // Pages: the dashboard runs only its own script; files of the tested app run nothing.
  const csp = async (p) => (await d.request(p)).headers["content-security-policy"];
  assert.match(await csp("/"), /script-src 'nonce-/);
  assert.doesNotMatch(await csp("/"), /unsafe-inline/);
  writeFileSync(path.join(runDir, "app.html"), "<script>alert(1)</script>");
  assert.match(await csp(`/runs/${id}/app.html`), /^sandbox; default-src 'none'/);
  assert.equal(qa("report", runDir).code, 0);
  assert.match(await csp(`/runs/${id}/report.html`), /script-src 'sha256-[^' ]+'$/, "the report runs its own script, not what the tested app got into it");

  // Actions: JSON from this page only.
  assert.equal((await d.post({ type: "message", text: "x" }, { cookie: "" })).status, 403);
  assert.equal((await d.post({ type: "message", text: "x" }, { origin: "http://evil.test" })).status, 403);
  assert.equal((await d.post({ type: "message", text: "x" }, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await d.post({ type: "message", text: "x".repeat(70_000) })).status, 413);
  for (const bad of [{ type: "message", text: " " }, { type: "rm" }, { type: "mode", mode: "yolo" }, { type: "flow", id: "--enable" }, { type: "decide", run: "..", finding: "F1", kind: "ignore", reason: "x" }, { type: "decide", run: id, finding: "F1", kind: "intended", reason: "" }, null])
    assert.equal((await d.post(bad)).json.ok, false, JSON.stringify(bad));
  assert.equal(inbox(qa, "--json").trim(), "[]", "nothing refused was logged");

  // One per repo; --stop ends it and removes its link; a stale file is not trusted.
  assert.match(qa("dashboard").out, /already running: http:/);
  assert.equal(qa("dashboard", "--stop").code, 0);
  await d.ended;
  assert.ok(!existsSync(statePath));
  writeFileSync(statePath, JSON.stringify({ pid: process.pid, port: Number(d.port), url: d.url }));
  assert.match(qa("dashboard", "--stop").out, /no dashboard running/, "another program's pid is left alone (this test would die)");
});

test("a dashboard can be found as long as it runs: it writes its file again, and ends when it can't matter any more", async () => {
  const { qaDir } = makeRepo("qagaze-dash-");
  const state = path.join(qaDir, "reports", "dashboard.json");
  const ended = [];
  let saved = 0;
  const save = () => (saved++, mkdirSync(path.dirname(state), { recursive: true }), writeFileSync(state, JSON.stringify({ pid: process.pid })));
  const check = stayFindable(qaDir, state, save, (why) => ended.push(why));
  await check(); // reports/ is gone
  await check();
  assert.equal(saved, 1);

  // Two were started at once, and the other one wrote the file last.
  const server = http.createServer((q, s) => (s.setHeader("content-type", "application/json"), s.end(JSON.stringify({ pid: process.ppid, qaDir }))));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  writeFileSync(state, JSON.stringify({ pid: process.ppid, port, url: `http://127.0.0.1:${port}/?t=k` }));
  await check();
  assert.match(ended.pop(), /another dashboard of this repo runs/);
  assert.equal(saved, 1);
  await new Promise((r) => server.close(r));
  await check(); // the other one ended
  assert.deepEqual([saved, ended.length], [2, 0]);

  // A branch without qagaze/: time to come back before it ends, and nothing is written there.
  const config = path.join(qaDir, "qa.config.json");
  const text = readFileSync(config, "utf8");
  rmSync(config);
  rmSync(path.dirname(state), { recursive: true });
  await check(0);
  await check(59_000);
  writeFileSync(config, text);
  await check(70_000);
  assert.equal(saved, 3);
  rmSync(config);
  await check(80_000);
  await check(139_000);
  assert.deepEqual([saved, ended.length], [3, 0]);
  await check(140_000);
  assert.match(ended.pop(), /no qagaze\/ any more/);
});

test("a dashboard whose reports/ was deleted is still stopped by --stop", { timeout: 20_000 }, async (t) => {
  const { repo, qaDir, qa } = makeRepo("qagaze-dash-");
  const d = await start(t, repo);
  rmSync(path.join(qaDir, "reports"), { recursive: true });
  const state = path.join(qaDir, "reports", "dashboard.json");
  for (const end = Date.now() + 10_000; !existsSync(state) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(state));
  assert.match(qa("dashboard").out, new RegExp(`already running: http://127.0.0.1:${d.port}/`));
  assert.match(qa("dashboard", "--stop").out, /stopped the dashboard/);
  await d.ended;
});

test("dashboard actions run the CLI's commands, and the agent reads them once with `qagaze inbox`", async (t) => {
  const { repo, qaDir, qa, bugs, cfg, flow } = makeRepo("qagaze-dash-");
  flow("login", "data: read");
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [finding("F1", "major", "Totals are wrong"), finding("F2", "minor", "Banner slides in")] });
  const d = await start(t, repo);
  const run = async () => JSON.parse((await d.request(`/api/run?id=${id}`)).text);
  const state = async () => JSON.parse((await d.request("/api/state")).text);

  // Triage works on a run that was judged but never reported: it reports it first.
  assert.ok(!existsSync(path.join(runDir, "ledger.json")));
  let r = await d.post({ type: "triage", run: id, finding: "F1", title: "Totals are wrong", priority: "p1" });
  assert.equal(r.json.ok, true, r.text);
  assert.equal(bugs()["Totals are wrong"].priority, "p1");
  assert.equal((await d.post({ type: "triage", run: id, finding: "F1", title: "Totals are wrong", severity: "minor" })).json.ok, true);
  assert.deepEqual([bugs()["Totals are wrong"].priority, bugs()["Totals are wrong"].userSeverity], ["p1", "minor"], "one doesn't clear the other");

  // A ruling rebuilds the report; taking it back reopens the bug.
  assert.equal((await d.post({ type: "decide", run: id, finding: "F2", title: "Banner slides in", kind: "false-positive", reason: "--by design, é✓" })).json.ok, true);
  assert.equal(bugs()["Banner slides in"].status, "wontfix");
  const ruled = (await run()).findings.find((f) => f.title === "Banner slides in");
  assert.deepEqual([ruled.accepted.kind, ruled.accepted.reason], ["false-positive", "--by design, é✓"]);
  assert.match(readFileSync(path.join(runDir, "report.html"), "utf8"), /Accepted by decisions/);
  assert.equal((await d.post({ type: "undecide", run: id, decision: ruled.accepted.id, title: "Banner slides in" })).json.ok, true);
  assert.equal(bugs()["Banner slides in"].status, "open");
  assert.equal(readdirSync(path.join(qaDir, "knowledge", "decisions")).filter((n) => n.endsWith(".md")).length, 0);
  assert.equal(ruled.accepted.rule, null, "about this finding only");
  // A rule covers others too: the page can say so, and the agent is told about all of them.
  assert.equal(qa("decide", "--title", "^(Totals|Banner)", "--kind", "ignore", "--reason", "old design", "--id", "old-design").code, 0);
  assert.deepEqual((await run()).findings.map((f) => f.accepted?.rule), ["title /^(Totals|Banner)/", "title /^(Totals|Banner)/"]);
  assert.equal((await d.post({ type: "undecide", run: id, decision: "old-design", title: "Banner slides in" })).json.ok, true);
  assert.deepEqual((await run()).findings.map((f) => f.accepted), [null, null]);

  // Plan: mode, flows, approval. Clicks at the same moment don't overwrite each other.
  const two = await Promise.all([d.post({ type: "mode", mode: "read-only" }), d.post({ type: "flow", id: "login", enabled: false, reason: "being redesigned" })]);
  assert.ok(two.every((x) => x.json.ok), two.map((x) => x.text).join());
  assert.equal(cfg().mode, "read-only");
  assert.deepEqual(cfg().disabled, { login: "being redesigned" });
  assert.equal((await d.post({ type: "flow", id: "login", enabled: true })).json.ok, true);
  assert.equal((await d.post({ type: "flow", id: "nope", enabled: false })).json.ok, false);
  assert.equal((await d.post({ type: "approve" })).json.ok, true);
  assert.deepEqual((await state()).approved.flows, ["login"]);
  assert.equal((await d.post({ type: "message", text: "Re-check F1\non a phone" })).json.ok, true);

  // The agent: --peek leaves it unread, reading marks it, and only what's new comes next.
  assert.ok((await state()).inbox.unread >= 9);
  assert.match(inbox(qa, "--peek"), /Re-check F1/);
  const said = inbox(qa);
  for (const re of [/priority p1/i, /false-positive.*--by design, é✓/, /read-only/, /being redesigned/, /[Aa]pproved the plan/, /Removed the rule old-design \(title \/\^\(Totals\|Banner\)\/\): every finding it covered counts again/, /Re-check F1\s+on a phone/]) assert.match(said, re);
  assert.match(said, /Failed: [^\n]*nope[^\n]*\n/, "what didn't happen says so first");
  assert.match(said, /\d action\(s\) already applied · 1 failed \(nothing was changed\) · 2 message\(s\)/);
  assert.equal((await state()).inbox.unread, 0);
  assert.doesNotMatch(inbox(qa), /Re-check F1/);
  await d.post({ type: "message", text: "Run QA" });
  assert.deepEqual(JSON.parse(inbox(qa, "--json")).map((e) => e.text), ["Run QA"]);
  assert.match(inbox(qa, "--all"), /Re-check F1/);

  // Deleting reports/inbox.jsonl starts over instead of hiding the next entries.
  rmSync(path.join(qaDir, "reports", "inbox.jsonl"));
  await d.post({ type: "message", text: "Still here?" });
  assert.match(inbox(qa), /Still here\?/);
  rmSync(path.join(qaDir, "reports", "inbox.jsonl"));
  for (const text of ["Hello?", "Anyone?"]) await d.post({ type: "message", text });
  assert.match(inbox(qa), /Hello\?[\s\S]*Anyone\?/, "also when there are more than were read before");
});

test("dashboard: what it says about a draft, broken judgments and runs the ledger doesn't keep", async (t) => {
  const { repo, qaDir, qa } = makeRepo("qagaze-dash-");
  const d = await start(t, repo);
  const F1 = finding("F1", "major", "Totals are wrong");
  const { id, runDir } = makeRun(qaDir, 1, { flows: { login: "passed" }, findings: [F1] });
  const run = async (which = id) => JSON.parse((await d.request(`/api/run?id=${which}`)).text);

  // A build run's new findings have no bug file to keep a priority on; a known bug has one.
  const unfrozen = (dir) => {
    const file = path.join(dir, "results.json");
    const r = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...r, run: { ...r.run, frozen: false, env: { SHOP_USER: "problem_user" } } }));
  };
  assert.equal(qa("report", runDir).code, 0);
  const two = makeRun(qaDir, 2, { flows: { login: "passed" }, findings: [F1, finding("F2", "minor", "Banner slides in"), finding("F3", "minor", "Clicks the wrong tab", { category: "test-bug" })] });
  unfrozen(two.runDir);
  const f = (await run(two.id)).findings;
  assert.deepEqual(f.map((x) => [x.triageable, !!x.notKept]), [[true, true], [false, true], [false, false]]);
  const list = JSON.parse((await d.request("/api/state")).text).runs;
  assert.deepEqual(list.map((x) => x.env), ["SHOP_USER=problem_user", ""]);

  // Broken: named under `problems`, and what is there keeps its position (it's what decide and triage go by).
  judge(runDir, { findings: [null, { ...F1, id: undefined, evidence: "screens/x/1.png" }], checklist: [null, { area: "Account", check: "Opens", result: "pass" }] });
  const broken = await run();
  assert.match(broken.problems.errors.join("\n"), /findings\[0\]: must be an object/);
  assert.deepEqual([broken.findings.map((x) => x.ref), broken.findings[1].evidence, broken.checklist.length], [["1", "2"], ["screens/x/1.png"], 1]);

  // A draft isn't a judgment yet.
  assert.equal(qa("report", "--draft", id, "--force").code, 0);
  const draft = await run();
  assert.deepEqual([draft.verdict, draft.findings, draft.problems], [undefined, undefined, undefined]);
});

test("report.html: all of it fits, on a phone too, and has no accessibility violations", { skip: !bundled && !system && "no Chromium installed", timeout: 60_000 }, async (t) => {
  const { qaDir, qa } = makeRepo("qagaze-dash-");
  const long = "div[data-testid=averyveryverylongselectorwithoutanyspaces]".repeat(4);
  const { runDir } = makeRun(qaDir, 1, {
    flows: { login: "passed", edit: "failed" },
    findings: [finding("F1", "blocker", "Cents are dropped from a payment", { flow: "edit", step: 2, source: "check", category: "product-bug", confidence: "low", cause: long }), finding("F2", "minor", `Cut off: ${long}`)],
    checklist: [{ area: "Account", check: long, result: "fail", finding: "F1" }],
  });
  const file = path.join(runDir, "results.json");
  const r = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(r.run, { repo: "northwind-storefront-and-administration", checks: { a11yImpact: "serious" } });
  Object.assign(r.gate, { checks: { a11y: { mode: "warn" }, budgets: { mode: "warn" } } });
  r.network = [{ method: "GET", url: `http://localhost/${long}`, status: 500, count: 2 }];
  const page = (step, url, status, more) => ({ step, url, status, from: "/", depth: 1, ...more });
  r.crawl = { settings: {}, pages: [page(1, "/a", 200, { redirectedTo: `/${long}` }), page(2, `/${long}`, 500, { pageErrors: [long] })], brokenLinks: [{ url: `/${long}`, status: 500, from: "/a" }], external: [{ url: `https://example.com/${long}`, from: "/a" }], skipped: [] };
  for (const f of r.flows) {
    f.a11y = [{ id: "color-contrast", impact: "serious", help: "Elements must meet minimum color contrast ratio thresholds", helpUrl: "https://example.com", step: 1, steps: [1], nodes: 9, targets: [long, long] }];
    f.budgets = [{ name: "lcpMs", mode: "warn", max: 2500, actual: 3100, breached: true, step: 2 }];
  }
  writeFileSync(file, JSON.stringify(r));
  const reported = qa("report", runDir);
  assert.equal(reported.code, 0, reported.out);

  const browser = await chromium.launch({ executablePath: bundled ? undefined : system });
  t.after(() => browser.close());
  const tab = await browser.newPage();
  const axe = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
  for (const [width, colorScheme] of [[1280, "light"], [375, "light"], [375, "dark"]]) {
    await tab.setViewportSize({ width, height: 900 });
    await tab.emulateMedia({ colorScheme });
    await tab.goto(pathToFileURL(path.join(runDir, "report.html")).href);
    await tab.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
    // Text that sticks out of its box makes the page wider, also where no element does.
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width}px`);
    // What a finding or a crawled page says is wrong has room.
    const wide = (selector) => tab.locator(selector).last().evaluate((el) => el.clientWidth / el.closest(".card").clientWidth);
    assert.ok((await wide(".finding > .grow")) > 0.7, `a finding's text at ${width}px`);
    if (width < 700) assert.ok((await wide("#crawl td:last-child")) > 0.7, "a page's problems on a phone");
    await tab.evaluate(axe);
    const { violations } = await tab.evaluate(() => window.axe.run());
    assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target} ${n.failureSummary}`).join(" | ")}`), [], `axe, ${width}px ${colorScheme}`);
  }
});

test("the dashboard page: findings, plan and messages by hand; no script errors, no accessibility violations", { skip: !bundled && !system && "no Chromium installed", timeout: 120_000 }, async (t) => {
  const { repo, qaDir, qa, bugs, cfg, flow } = makeRepo("qagaze-dash-");
  flow("login", "data: read");
  flow("edit");
  const first = path.join(makeRun(qaDir, 1, { flows: { login: "passed" } }).runDir, "results.json");
  const r = JSON.parse(readFileSync(first, "utf8"));
  writeFileSync(first, JSON.stringify({ ...r, run: { ...r.run, env: { SHOP_USERNAME: "performance_glitch_user_with_a_long_name" } } })); // the run list has to fit all the same
  const { runDir } = makeRun(qaDir, 2, {
    flows: { login: "passed", edit: "failed" },
    findings: [
      finding("F1", "blocker", "Settings is a 404", { flow: "edit", step: 2, source: "check", category: "product-bug", repro: ["Sign in", "Open /settings"], cause: "No route.", fix: "Add it." }),
      finding("F2", "minor", "Hello <img src=x onerror=window.pwned=1>", { confidence: "low" }),
      finding("F3", "info", "The script checks too little", { category: "test-bug" }),
    ],
    checklist: [{ area: "Account", check: "Settings opens", result: "fail", finding: "F1" }, { area: "Account", check: "Wrong password", result: "not-tested", note: "no flow yet" }],
  });
  assert.equal(qa("report", runDir).code, 0);
  const d = await start(t, repo);
  const browser = await chromium.launch({ executablePath: bundled ? undefined : system });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("request", (r) => new URL(r.url()).origin !== d.base && !r.url().startsWith("data:") && errors.push(`outside request: ${r.url()}`));
  const toast = (text) => page.getByText(text, { exact: true }).waitFor();
  const row = (title) => page.locator("details.finding", { hasText: title });

  await page.goto(d.url);
  await page.getByRole("heading", { name: "Findings" }).waitFor();
  assert.equal(new URL(page.url()).search, "", "the key doesn't stay in the address bar");
  assert.equal(await page.evaluate(() => window.pwned), undefined, "a finding's text is only text");

  // Findings: priority, severity, a ruling and its undo.
  await row("Hello <img").locator("summary").click();
  await row("Hello <img").getByLabel("Priority").selectOption("p0");
  await toast("Priority P0 saved");
  assert.equal(Object.values(bugs()).find((b) => b.title.startsWith("Hello")).priority, "p0");
  await row("Hello <img").getByRole("button", { name: "False positive" }).click();
  await page.keyboard.type("It's a greeting"); // the reason field has the focus
  await page.keyboard.press("Enter");
  await toast("Marked false positive");
  await page.getByText("Marked as not a problem (1)").click(); // the finding is still open in there
  await row("Hello <img").getByRole("button", { name: "Undo" }).click();
  await toast("Taken back: it counts again");
  await page.getByText("Marked as not a problem").waitFor({ state: "detached" }); // the message shows before the page is redrawn
  // A rule covers more than the finding: the page says so, and asks before it goes. Also from a failed check, which it doesn't hide.
  assert.equal(qa("decide", "--title", "^(Settings|The script)", "--kind", "ignore", "--reason", "Not now", "--id", "not-now").code, 0);
  await row("Settings is a 404").getByText("This is a rule: title /^(Settings|The script)/. It covers 2 findings in this run").waitFor();
  await page.getByRole("heading", { name: "The flow contradicts a decision (1)" }).waitFor();
  const asked = [];
  const remove = async (answer) => {
    page.once("dialog", (x) => (asked.push(x.message()), x[answer]()));
    await row("Settings is a 404").getByRole("button", { name: "Remove this rule" }).click();
  };
  await remove("dismiss");
  await remove("accept"); // the button is still there after a no
  await toast("Rule removed: what it covered counts again");
  assert.match(asked[0], /^Remove the rule not-now\? It covers 2 findings in this run\./);
  await row("The script checks too little").locator("summary").click();
  await row("The script checks too little").getByText("not a bug in the app, so it has no priority").waitFor();

  // Plan: mode, a flow off with a reason (Escape cancels first), and back on, approval.
  await page.getByRole("radio", { name: /Read-only/ }).check();
  await toast("Mode is now read-only");
  assert.equal(cfg().mode, "read-only");
  const login = page.getByRole("switch", { name: "Run login works" });
  await login.click();
  await page.keyboard.press("Escape");
  assert.equal(await login.isChecked(), true, "Escape leaves it on");
  await login.click();
  await page.keyboard.type("later");
  await page.keyboard.press("Enter");
  await toast("Switched off login");
  assert.deepEqual(cfg().disabled, { login: "later" });
  await login.click();
  await toast("Switched on login");
  await page.getByRole("button", { name: "Approve plan" }).click();
  await page.getByText(/You approved this plan at/).waitFor();

  // A message, and what the agent then sees.
  await page.getByLabel("Message your agent").fill("Re-check F1");
  await page.getByRole("button", { name: "Send" }).click();
  await toast("Sent to the agent's inbox");
  assert.match(inbox(qa), /Re-check F1/);
  await page.getByText("not read by the agent yet").waitFor({ state: "detached" });

  // An action that fails says so and puts the control back.
  await page.route("**/api/action", (r) => r.abort());
  await page.getByRole("radio", { name: /Full/ }).click();
  await toast("The dashboard isn't answering. Nothing was changed.");
  await page.waitForFunction(() => document.querySelector('[data-k="mode:read-only"]').checked);
  await page.unroute("**/api/action");

  // A broken qa.config.json is said on the page, and it recovers once that's fixed.
  cfg((c) => ({ ...c, disabled: [] }));
  await page.getByText(/The plan can't be made|disabled must be/).first().waitFor();
  cfg((c) => ({ ...c, disabled: undefined }));
  await page.getByRole("radio", { name: /Standard/ }).waitFor();
  errors.splice(0, errors.length, ...errors.filter((e) => !/status of (404|500)|ERR_FAILED/.test(e))); // the two failures above

  // The run picker, and axe on the whole page: desktop, dark, phone.
  const card = page.getByRole("region", { name: "Run", exact: true });
  await card.getByText("1 of 2 flows passed").waitFor();
  await page.getByLabel("Run shown").focus(); // as a person does: the list keeps the focus while it changes
  await page.keyboard.press("ArrowDown");
  await page.getByText("No findings in this run.").waitFor();
  await card.getByText("1 of 1 flow passed").waitFor();
  await page.getByLabel("Run shown").selectOption({ index: 0 });
  await row("Settings is a 404").waitFor();
  const axe = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
  for (const [width, colorScheme] of [[1280, "light"], [1280, "dark"], [375, "light"]]) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width}px`);
    await page.evaluate(axe); // over the devtools protocol: the page's CSP doesn't apply
    const { violations } = await page.evaluate(() => window.axe.run());
    assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target} ${n.failureSummary}`).join(" | ")}`), [], `axe, ${width}px ${colorScheme}`);
  }

  // The full report: its script enlarges a screenshot, and it's the only one that runs.
  const report = await context.newPage();
  await report.goto(await page.getByRole("link", { name: "Full report" }).evaluate((a) => a.href));
  await report.locator("img.shot").first().click();
  await report.locator("dialog[open] img").waitFor();
  await report.evaluate(() => {
    const a = Object.assign(document.createElement("a"), { href: "javascript:window.pwned=1", id: "planted" });
    document.body.append(a);
    a.click();
  });
  await report.waitForTimeout(200);
  assert.equal(await report.evaluate(() => window.pwned), undefined, "a javascript: link does nothing");
  await report.close();

  // Judgments the page can't draw: it says so in that part, and the rest stays current.
  await page.route("**/api/run?*", async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), checklist: [null] } });
  });
  await page.getByText("This part of judgments.json can't be shown; ask the agent to run `qagaze report`.").waitFor();
  assert.equal(await page.getByText(/The dashboard stopped/).count(), 0);
  cfg((c) => ({ ...c, mode: "read-only" }));
  await page.waitForFunction(() => document.querySelector('[data-k="mode:read-only"]').checked);
  await page.unroute("**/api/run?*");
  await page.getByText("This part of judgments.json can't be shown").waitFor({ state: "detached" });
  errors.splice(0, errors.length, ...errors.filter((e) => !/TypeError/.test(e))); // logged by the page for that part

  // The server goes away: the page says so instead of looking alive.
  d.child.kill();
  await page.getByText(/The dashboard stopped/).waitFor();
  assert.deepEqual(errors.filter((e) => !/ERR_CONNECTION_REFUSED/.test(e)), []);
});
