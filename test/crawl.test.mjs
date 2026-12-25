// `qagaze crawl` against the fixture app (test/fixtures/app/server.mjs): the planted crawl bugs
// show up in results.json, /logout and the external link aren't visited, --depth and --max-pages
// hold, and a clean app passes the gate. Browser parts need Chromium; skipped otherwise.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crawlFromEvents, crawlSettings, crawlTimeout, DEFAULT_EXCLUDE } from "../src/crawl.mjs";
import { crawlLine, crawlNotes, validateJudgments } from "../src/report.mjs";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser, UsageError } from "../src/util.mjs";
import { atMost, CLI, makeRepo } from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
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
  // Several starts: pages that no link leads to.
  assert.deepEqual(crawlSettings({ start: ["/", "/settings"] }).start, ["/", "/settings"]);
  assert.deepEqual(crawlSettings({ start: ["/x"] }, { start: ["/", "/settings"] }).start, "/x");
  assert.deepEqual(crawlSettings({}, { start: ["/", "/settings"] }).start, ["/", "/settings"]);
  assert.throws(() => crawlSettings({}, { start: [] }), /crawl start/);
  assert.throws(() => crawlSettings({}, { start: ["/", 3] }), /crawl start/);
  for (const p of ["/logout", "/account/log-out", "/SignOut", "/items/3/delete", "/remove?id=1", "/users/sign_out", "/log_out", "/items/3/destroy"]) assert.ok(new RegExp(DEFAULT_EXCLUDE, "i").test(p), p);
  assert.ok(!new RegExp(DEFAULT_EXCLUDE, "i").test("/blog/hello-week"));
});

test("crawl time limit: crawl.timeout, else 15 s a page and at least flowTimeout", () => {
  assert.equal(crawlTimeout({ flowTimeout: "10m" }, 10), "600s");
  assert.equal(crawlTimeout({ flowTimeout: "10m" }, 300), "4500s");
  assert.equal(crawlTimeout({ flowTimeout: "2h" }, 300), "7200s");
  assert.equal(crawlTimeout({ flowTimeout: "10m", crawl: { timeout: "3m" } }, 300), "3m");
  assert.throws(() => crawlTimeout({ flowTimeout: "10m", crawl: { timeout: "soon" } }, 5), /crawl\.timeout/);
});

test("crawl section from events: every page adds to the lists, so a crawl that was cut short has them too", () => {
  const settings = { start: "/", depth: 3, maxPages: 50 };
  const from = "/";
  const step = (index, consoleErrors, failedRequests, console = []) => ({ type: "step", index, console, failedRequests, totals: { consoleErrors, failedRequests: failedRequests.length } });
  const events = [
    { type: "crawl", queued: [{ url: "/", from: null }] },
    step(1, 3, [{ status: 500 }], [{ text: "[pageerror] x is not defined" }, { text: "one" }, { text: "two" }]),
    { type: "crawl", page: { step: 1, url: "/", status: 200, from: null, pageErrors: ["x is not defined"] }, visited: ["/"], external: [{ url: "https://x.test/", from }], menus: ["Settings"], skipped: [{ url: "/logout", from, reason: "excluded" }], files: [{ url: "/a.pdf", from }], queued: [{ url: "/gone", from }, { url: "/me", from }, { url: "/login", from }, { url: "/a", from }, { url: "/b", from }] },
    step(2, 0, [{ status: 404 }, { status: 404 }]),
    { type: "crawl", page: { step: 2, url: "/gone", status: 404, from }, visited: ["/gone"] },
    { type: "crawl", page: { step: 3, url: "/me", status: 200, from, redirectedTo: "/login" }, visited: ["/me", "/login"], origin: "http://127.0.0.1" },
    { type: "crawl", page: { step: 3, url: "/me", status: 200, from, redirectedTo: "/login", error: "stopped responding" }, origin: "http://127.0.0.1" },
  ];
  const cut = crawlFromEvents(events, settings);
  assert.deepEqual(cut.pages.map((p) => [p.url, p.consoleErrors, p.failedRequests, p.error]), [["/", 2, 1, undefined], ["/gone", 0, 1, undefined], ["/me", undefined, undefined, "stopped responding"]], "neither the 404 of the page itself nor an uncaught error counts twice");
  assert.deepEqual(cut.brokenLinks, [{ url: "/gone", status: 404, from }]);
  assert.deepEqual(cut.files, [{ url: "/a.pdf", from }]);
  assert.deepEqual([cut.settings, cut.external, cut.menus, cut.origin, cut.partial], [settings, [{ url: "https://x.test/", from }], ["Settings"], "http://127.0.0.1", true]);
  assert.deepEqual(cut.skipped, [
    { url: "/logout", from, reason: "excluded" },
    { url: "/a", from, reason: "not finished: the crawl ended here" },
    { url: "/b", from, reason: "not reached: the crawl ended before it" },
  ]);
  assert.match(crawlLine(cut), /partial/);

  const whole = crawlFromEvents([...events, { type: "crawl", skipped: ["/a", "/b"].map((url) => ({ url, from, reason: "max pages (3)" })) }], settings);
  assert.equal(whole.partial, undefined);
  assert.deepEqual(whole.skipped.map((s) => s.url), ["/logout", "/a", "/b"]);
  assert.equal(crawlFromEvents([], settings), null);
});

test("crawl notes: what the numbers don't say", () => {
  const cr = (pages, more = {}) => ({ pages, brokenLinks: [], external: [], skipped: [], ...more });
  const page = (more) => ({ url: "/", status: 200, from: null, depth: 0, ...more });
  assert.deepEqual(crawlNotes(cr([page()])), []);
  assert.deepEqual(crawlNotes(cr([page({ redirectedTo: "/en" })])), ["start page / redirected to /en"]);
  assert.deepEqual(crawlNotes(cr([page({ redirectedTo: "/signin", signIn: true })])), ["start page / redirected to /signin: pages behind the sign-in were not crawled"]);
  // A start page that is the sign-in page itself hides nothing when the others are open.
  const signIn = page({ url: "/sign-in", signIn: true });
  assert.deepEqual(crawlNotes(cr([page(), signIn])), ["start page /sign-in asks to sign in"]);
  assert.deepEqual(crawlNotes(cr([signIn])), ["start page /sign-in asks to sign in: pages behind the sign-in were not crawled"]);
  assert.match(crawlNotes(cr([page(), page({ url: "/admin", redirectedTo: "/login", signIn: true })]))[0], /not crawled$/);
  assert.deepEqual(crawlNotes(cr([page()], { skipped: [{ url: "/feed.xml", from: null, reason: "not HTML (file extension)" }] })), ["start page /feed.xml was not crawled: not HTML (file extension)"]);
  assert.deepEqual(crawlNotes(cr([page()], { menus: ["Auth", "Errors"] })), ["2 collapsed menus were not opened (Auth, Errors): pages behind them may be missing, add them with --start"]);
  assert.match(crawlLine(cr([page(), page({ url: "/x", from: "/", notFound: true })])), /^2 pages, 0 broken links, 1 answering 200 with the app's "not found" page/);
  // Runs of 0.6.0 have none of the new fields.
  assert.deepEqual(crawlNotes({ settings: { start: "/" }, pages: [page()], brokenLinks: [], external: [], skipped: [] }), []);
});

test("a crawl run needs no matches_spec for a pass verdict", () => {
  const results = { run: { kind: "crawl" }, gate: { status: "passed" }, flows: [{ id: "crawl", spec: null, status: "passed", steps: [{ index: 1, name: "1. /", status: "passed" }] }] };
  const j = { verdict: "pass", summary: "All pages render.", findings: [], steps: [{ flow: "crawl", step: 1, verdict: "ok" }] };
  assert.deepEqual(validateJudgments(j, results, ".").errors, []);
  const asRun = { ...results, run: { kind: "run" } };
  assert.ok(validateJudgments(j, asRun, ".").errors.some((e) => /matches_spec/.test(e)));
});

const opts = { skip: !ready && "no Chromium installed", timeout: 300_000 };
const turn = atMost(2); // browsers at a time

/** A repo around the fixture app with these bugs planted: { url, qa(...args) → { status, stdout, stderr }, latest() → { dir, r } }. */
async function site(bugs, crawl) {
  const { repo, qaDir, cfg } = makeRepo("crawl-");
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  cpSync(path.join(here, "fixtures", "app", "server.mjs"), path.join(repo, "server.mjs"));
  const start = `${bugs ? `FIXTURE_BUGS=${bugs} ` : ""}PORT=${port} PID_FILE=server.pid node server.mjs`;
  cfg((c) => ({ ...c, ...(crawl ? { crawl } : {}), app: { ...c.app, baseUrl: url, start, stop: "kill $(cat server.pid)", healthPath: "/healthz", startTimeoutSec: 20 } }));
  const env = { ...process.env, NO_COLOR: "1", QA_HEADED: "" };
  delete env.FIXTURE_BUGS;
  const cli = (args) => new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { cwd: repo, env }, (e, stdout, stderr) => resolve({ status: e ? e.code : 0, stdout, stderr })));
  const qa = (...args) => (args[0] === "crawl" ? turn(() => cli(args)) : cli(args));
  const latest = () => {
    const dir = path.join(qaDir, "reports", readlinkSync(path.join(qaDir, "reports", "latest")));
    return { dir, r: JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8")) };
  };
  return { url, qa, latest };
}

// The crawls have nothing to do with each other, so they run side by side.
describe("qagaze crawl on the fixture app", { concurrency: true }, () => {
  test("planted bugs: a broken nav link, an uncaught error on /blog, a 500 fetch on /pricing", opts, async () => {
    const { url, qa, latest } = await site("broken-link,console-error,api-500");
    const res = await qa("crawl");
    assert.equal(res.status, 1, res.stdout + res.stderr);
    await assert.rejects(fetch(url), "the crawl stopped the app it started");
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
    assert.deepEqual([byUrl["/careers"], byUrl["/blog"]].map((p) => [p.consoleErrors, p.failedRequests]), [[0, 0], [0, 0]], "said already: a 404, an uncaught error");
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
    assert.match(summary, /\| \d+ \| \/careers \| 404 \| \/ \| 1 \| HTTP 404 \|/);
    assert.match(summary, /- \/logout: excluded \(from \/\)/);
    assert.match(readFileSync(path.join(dir, "review.md"), "utf8"), /\*\*Crawl run\*\*/);
    const html = readFileSync(path.join(dir, "report.html"), "utf8");
    assert.ok(html.includes('id="crawl"') && html.includes("/careers") && html.includes("https://example.com/"));
    assert.match(res.stdout, /crawl: {3}\d+ pages, 1 broken link, 1 external/);
    assert.equal((await qa("watch", "latest")).status, 0);
  });

  test("accessibility checks and page budgets cover crawled pages too (warn by default: the gate passes)", opts, async () => {
    const { qa, latest } = await site("missing-alt,slow-page");
    const checked = await qa("crawl");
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
  });

  test("a clean app passes the gate, and a pass judgment needs no matches_spec; usage errors exit 2", opts, async () => {
    const { qa, latest } = await site();
    const clean = await qa("crawl");
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    const c = latest();
    assert.equal(c.r.gate.status, "passed");
    assert.deepEqual(c.r.crawl.brokenLinks, []);
    assert.ok(c.r.crawl.pages.every((p) => !p.pageErrors && p.status < 400));
    writeFileSync(path.join(c.dir, "judgments.json"), JSON.stringify({ judgedBy: "test", verdict: "pass", summary: "Every page renders.", findings: [], steps: c.r.flows[0].steps.map((s) => ({ flow: "crawl", step: s.index, verdict: "ok" })) }));
    const rep = await qa("report", c.dir);
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);

    // Usage errors exit 2.
    assert.equal((await qa("crawl", "--depth", "x")).status, 2);
    assert.equal((await qa("crawl", "--start", "https://example.com/")).status, 2);
  });

  test("--max-pages and --depth hold", opts, async () => {
    const [few, near] = await Promise.all([site(), site()]);
    const [a, b] = await Promise.all([few.qa("crawl", "--max-pages", "3"), near.qa("crawl", "--depth", "1")]);
    assert.equal(a.status, 0, a.stdout + a.stderr);
    let x = few.latest().r.crawl;
    assert.equal(x.pages.length, 3);
    assert.ok(x.skipped.some((s) => s.reason === "max pages (3)"));
    assert.equal(b.status, 0, b.stdout + b.stderr);
    x = near.latest().r.crawl;
    assert.ok(x.pages.every((p) => p.depth <= 1));
    assert.ok(!x.pages.some((p) => p.url === "/blog/hello-week"));
    assert.ok(x.skipped.some((s) => s.url === "/blog/hello-week" && s.reason === "depth limit (1)"));
  });

  test("a page still loading after crawl.settleMs is captured as it is and marked", opts, async () => {
    const { qa, latest } = await site("slow-page", { settleMs: 700 });
    assert.equal((await qa("crawl", "--start", "/help", "--depth", "0")).status, 0);
    const slow = latest();
    assert.equal(slow.r.crawl.settings.settleMs, 700);
    assert.match(slow.r.crawl.pages[0].unsettled, /\w/);
    assert.match(readFileSync(path.join(slow.dir, "summary.md"), "utf8"), /still unfinished when captured/);
  });
});
