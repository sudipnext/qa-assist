// `qagaze crawl` against the fixture app (test/fixtures/app/server.mjs): the planted crawl bugs
// show up in results.json, /logout and the external link aren't visited, --depth and --max-pages
// hold, and a clean app passes the gate. Browser parts need Chromium; skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crawlFromEvents, crawlSettings, DEFAULT_EXCLUDE } from "../src/crawl.mjs";
import { validateJudgments } from "../src/report.mjs";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser, UsageError } from "../src/util.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qagaze.mjs");
const ready = (await playwrightChromium()) || findBrowser({});

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

test("crawl settings: flags > qa.config.json crawl > defaults", () => {
  assert.deepEqual(crawlSettings({}, undefined), { start: "/", depth: 3, maxPages: 50, settleMs: 5000, include: [], exclude: [DEFAULT_EXCLUDE] });
  const cfg = { start: "/blog", depth: 1, maxPages: 9, exclude: "admin" };
  assert.deepEqual(crawlSettings({}, cfg), { start: "/blog", depth: 1, maxPages: 9, settleMs: 5000, include: [], exclude: ["admin"] });
  assert.deepEqual(crawlSettings({ start: "/x", depth: "0", "max-pages": "2", include: ["^/docs"], exclude: ["a", "b"] }, cfg), { start: "/x", depth: 0, maxPages: 2, settleMs: 5000, include: ["^/docs"], exclude: ["a", "b"] });
  assert.equal(crawlSettings({}, { settleMs: 0 }).settleMs, 0);
  assert.throws(() => crawlSettings({}, { settleMs: -1 }), /crawl\.settleMs/);
  assert.throws(() => crawlSettings({ depth: "-1" }), UsageError);
  assert.throws(() => crawlSettings({ "max-pages": "0" }), UsageError);
  assert.throws(() => crawlSettings({ "max-pages": "lots" }), UsageError);
  assert.throws(() => crawlSettings({ exclude: ["("] }), /bad regex/);
  assert.throws(() => crawlSettings({}, { maxPages: 1.5 }), /crawl\.maxPages/);
  for (const p of ["/logout", "/account/log-out", "/SignOut", "/items/3/delete", "/remove?id=1"]) assert.ok(new RegExp(DEFAULT_EXCLUDE, "i").test(p), p);
  assert.ok(!new RegExp(DEFAULT_EXCLUDE, "i").test("/blog/hello-week"));
});

test("crawl section from events: the final event, else the pages seen (partial)", () => {
  const settings = { start: "/", depth: 3, maxPages: 50 };
  const end = { type: "crawl", settings, pages: [{ url: "/", status: 200 }], brokenLinks: [], external: [{ url: "https://x.test/" }], skipped: [] };
  assert.deepEqual(crawlFromEvents([end], settings).external, [{ url: "https://x.test/" }]);
  const partial = crawlFromEvents([{ type: "crawl-page", page: { url: "/", status: 200, from: null } }, { type: "crawl-page", page: { url: "/gone", status: 404, from: "/" } }], settings);
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.brokenLinks, [{ url: "/gone", status: 404, from: "/" }]);
  assert.equal(crawlFromEvents([], settings), null);
});

test("a crawl run needs no matches_spec for a pass verdict", () => {
  const results = { run: { kind: "crawl" }, gate: { status: "passed" }, flows: [{ id: "crawl", spec: null, status: "passed", steps: [{ index: 1, name: "1. /", status: "passed" }] }] };
  const j = { verdict: "pass", summary: "All pages render.", findings: [], steps: [{ flow: "crawl", step: 1, verdict: "ok" }] };
  assert.deepEqual(validateJudgments(j, results, ".").errors, []);
  const asRun = { ...results, run: { kind: "run" } };
  assert.ok(validateJudgments(j, asRun, ".").errors.some((e) => /matches_spec/.test(e)));
});

test("qagaze crawl on the fixture app", { skip: !ready && "no Chromium installed", timeout: 300_000 }, async () => {
  const port = await freePort();
  const repo = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "qagaze-crawl-"));
  cpSync(path.join(here, "fixtures", "app", "server.mjs"), path.join(repo, "server.mjs"));
  const env = { ...process.env, NO_COLOR: "1", QA_HEADED: "" };
  delete env.FIXTURE_BUGS;
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env });
  assert.equal(qa("init", "--dir", repo).status, 0);
  const cfgPath = path.join(repo, "qagaze", "qa.config.json");
  const base = JSON.parse(readFileSync(cfgPath, "utf8"));
  const useApp = (bugs) => {
    const start = `${bugs ? `FIXTURE_BUGS=${bugs} ` : ""}PORT=${port} PID_FILE=server.pid node server.mjs`;
    writeFileSync(cfgPath, JSON.stringify({ ...base, app: { ...base.app, baseUrl: `http://127.0.0.1:${port}`, start, stop: "kill $(cat server.pid)", healthPath: "/healthz", startTimeoutSec: 20 } }));
  };
  const latest = () => {
    const dir = path.join(repo, "qagaze", "reports", readlinkSync(path.join(repo, "qagaze", "reports", "latest")));
    return { dir, r: JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8")) };
  };

  // Planted bugs: a broken nav link, an uncaught error on /blog, a 500 fetch on /pricing.
  useApp("broken-link,console-error,api-500");
  const res = qa("crawl");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const { dir, r } = latest();
  assert.equal(r.run.kind, "crawl");
  assert.deepEqual(r.flows.map((f) => f.id), ["crawl"]);
  assert.equal(r.gate.status, "failed");
  const cr = r.crawl;
  const byUrl = Object.fromEntries(cr.pages.map((p) => [p.url, p]));
  for (const p of ["/", "/about", "/pricing", "/blog", "/contact", "/help", "/blog/hello-week", "/careers"]) assert.ok(byUrl[p], `visited ${p}`);
  assert.equal(byUrl["/"].depth, 0);
  assert.equal(byUrl["/blog/hello-week"].depth, 2);
  assert.equal(byUrl["/blog/hello-week"].from, "/blog");
  // broken-link
  assert.deepEqual(cr.brokenLinks, [{ url: "/careers", status: 404, from: "/" }]);
  assert.equal(byUrl["/careers"].status, 404);
  // console-error (an uncaught TypeError): fails the page
  assert.match(byUrl["/blog"].pageErrors[0], /length/);
  const blogStep = r.flows[0].steps.find((s) => s.name.endsWith(" /blog"));
  assert.equal(blogStep.status, "failed");
  assert.ok(blogStep.console.some((m) => m.text.includes("[pageerror]")));
  // api-500: recorded, not gated
  assert.equal(byUrl["/pricing"].failedRequests, 1);
  assert.equal(r.flows[0].steps.find((s) => s.name.endsWith(" /pricing")).status, "passed");
  assert.ok(r.network.some((n) => n.url.endsWith("/api/plans") && n.status === 500));
  // Not visited: /logout (default exclude) and the external origin.
  assert.ok(!byUrl["/logout"]);
  assert.ok(cr.skipped.some((s) => s.url === "/logout" && s.reason === "excluded" && s.from === "/"));
  assert.deepEqual(cr.external.map((x) => x.url), ["https://example.com/"]);
  assert.ok(!r.flows[0].steps.some((s) => /example\.com|logout/.test(s.url ?? "")));
  // /dashboard (signed out) redirects to /login, which is then not crawled twice.
  assert.equal(byUrl["/dashboard"].redirectedTo, "/login");
  assert.equal(cr.pages.filter((p) => p.url === "/login" || p.redirectedTo === "/login").length, 1);
  // Evidence and outputs.
  for (const s of r.flows[0].steps) assert.ok(existsSync(path.join(dir, s.screenshot)), s.screenshot);
  assert.equal(r.flows[0].steps.length, cr.pages.length);
  assert.match(r.flows[0].steps[0].name, /^1\. \/$/);
  assert.match(r.flows[0].error, /1 broken link \(\/careers 404\).*uncaught page errors on \/blog/);
  const summary = readFileSync(path.join(dir, "summary.md"), "utf8");
  assert.match(summary, /^# QAGaze crawl run /);
  assert.match(summary, /## Crawl/);
  assert.ok(!summary.includes("Frozen:"));
  assert.match(summary, /\| \d+ \| \/careers \| 404 \| \/ \| 1 \| HTTP 404; 1 console error \|/);
  assert.match(summary, /- \/logout: excluded \(from \/\)/);
  assert.match(readFileSync(path.join(dir, "review.md"), "utf8"), /\*\*Crawl run\*\*/);
  const html = readFileSync(path.join(dir, "report.html"), "utf8");
  assert.ok(html.includes('id="crawl"') && html.includes("/careers") && html.includes("https://example.com/"));
  assert.match(res.stdout, /crawl: {3}\d+ pages, 1 broken link, 1 external/);
  assert.equal(qa("watch", "latest").status, 0);

  // --max-pages and --depth hold.
  useApp("");
  assert.equal(qa("crawl", "--max-pages", "3").status, 0);
  let x = latest().r.crawl;
  assert.equal(x.pages.length, 3);
  assert.ok(x.skipped.some((s) => s.reason === "max pages (3)"));
  assert.equal(qa("crawl", "--depth", "1").status, 0);
  x = latest().r.crawl;
  assert.ok(x.pages.every((p) => p.depth <= 1));
  assert.ok(!x.pages.some((p) => p.url === "/blog/hello-week"));
  assert.ok(x.skipped.some((s) => s.url === "/blog/hello-week" && s.reason === "depth limit (1)"));

  // Clean app: the full crawl passes the gate, and a pass judgment needs no matches_spec.
  const clean = qa("crawl");
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  const c = latest();
  assert.equal(c.r.gate.status, "passed");
  assert.deepEqual(c.r.crawl.brokenLinks, []);
  assert.ok(c.r.crawl.pages.every((p) => !p.pageErrors && p.status < 400));
  writeFileSync(path.join(c.dir, "judgments.json"), JSON.stringify({ judgedBy: "test", verdict: "pass", summary: "Every page renders.", findings: [], steps: c.r.flows[0].steps.map((s) => ({ flow: "crawl", step: s.index, verdict: "ok" })) }));
  const rep = qa("report", c.dir);
  assert.equal(rep.status, 0, rep.stdout + rep.stderr);

  // Usage errors exit 2.
  assert.equal(qa("crawl", "--depth", "x").status, 2);
  assert.equal(qa("crawl", "--start", "https://example.com/").status, 2);

  // Accessibility checks and page budgets cover crawled pages too (warn by default: the gate passes).
  useApp("missing-alt,slow-page");
  const checked = qa("crawl");
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const k = latest().r;
  assert.equal(k.gate.checks.a11y.mode, "warn");
  const alt = k.flows[0].a11y.find((v) => v.id === "image-alt");
  assert.ok(alt, JSON.stringify(k.flows[0].a11y));
  assert.match(k.flows[0].steps.find((s) => s.index === alt.step).name, / \/about$/);
  assert.equal(k.gate.checks.budgets.mode, "warn");
  assert.deepEqual(k.flows[0].budgets.map((b) => b.name), ["consoleErrors", "failedRequests", "lcpMs", "cls"]);
  // slow-page: /help looks unfinished when it loads, so the crawl waits for the late content and its LCP is caught.
  const lcp = k.flows[0].budgets.find((b) => b.name === "lcpMs");
  assert.ok(lcp.breached && lcp.actual > 2500, JSON.stringify(lcp));
  assert.match(k.flows[0].steps.find((s) => s.index === lcp.step).name, / \/help$/);
  assert.ok(k.crawl.pages.every((p) => !p.unsettled), "every page finished in time");

  // A page still loading after crawl.settleMs is captured as it is and marked.
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, crawl: { settleMs: 700 } }));
  assert.equal(qa("crawl", "--start", "/help", "--depth", "0").status, 0);
  const slow = latest();
  assert.equal(slow.r.crawl.settings.settleMs, 700);
  assert.match(slow.r.crawl.pages[0].unsettled, /\w/);
  assert.match(readFileSync(path.join(slow.dir, "summary.md"), "utf8"), /still unfinished when captured/);
});
