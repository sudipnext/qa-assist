// The pages that trip up a crawl, against two small servers in this process (`qagaze crawl --url`):
// links that are no page, redirects, slow and frozen pages, single-page-app 404s. Needs Chromium.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser } from "../src/util.mjs";
import { atMost, CLI, makeRepo } from "./helpers.mjs";

const ready = (await playwrightChromium()) || findBrowser({});
const opts = { skip: !ready && "no Chromium installed", timeout: 180_000 };

const html = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="icon" href="data:,"></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const links = (...paths) => paths.map((p) => `<a href="${p}">${p}</a>`).join(" ");
const later = (js, ms) => `<script>setTimeout(() => { ${js} }, ${ms})</script>`;

const servers = [];
const serve = (handler) =>
  new Promise((resolve) => {
    const s = http.createServer((req, res) => handler(req, res, (status, body, headers = {}) => (res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }), res.end(body)), new URL(`http://x${req.url}`))).listen(0, "127.0.0.1", () => resolve(s.address().port));
    servers.push(s);
  });

let app; // the app's port
let other; // another site's
let single; // a single-page app: 200 for every address
let parts; // the same, made of web components
let repo;
const asked = new Set(); // paths the app was asked for
const whenAsked = {}; // path -> what the test does then
before(async () => {
  other = await serve((req, res, send) => send(200, html("Third party", `<script>throw new Error("third-party bug")</script>`)));
  const pages = {
    "/": html("Home", links("/svg", "/auth/github", "/late", "/dl/1", "/api/data", "/nocontent", "/private/1", "/private/2", "/sse", "/plain", "/tall", "/gone", "/api/gone", "/old/1", "/old/2", "/pane")),
    "/svg": html("Svg", `<svg width="200" height="40" xmlns:xlink="http://www.w3.org/1999/xlink"><a href="/from-svg"><text y="20">one</text></a><a xlink:href="/from-xlink"><text y="20" x="90">two</text></a></svg>`),
    "/late": html("Late", `<p>checking</p>${later(`location.href = "http://127.0.0.1:${other}/oauth?state=1"`, 300)}`),
    "/login": html("Sign in", `<form><label>Password <input type="password"></label></form>`),
    "/sse": html("Live", `<p>updates</p><script>new EventSource("/events")</script>`),
    "/plain": html("Plain", "<p>nothing special</p>"),
    "/tall": html("Tall", `<div style="height:5000px">top</div><img loading="lazy" alt="" width="10" height="10" src="/far-down.gif"><div style="height:1200px"></div><p>${"word ".repeat(2500)}</p>`),
    "/pane": `<!doctype html><html lang="en"><title>Pane</title><link rel="icon" href="data:,"><body style="margin:0;height:100vh;display:flex"><nav style="width:200px">menu</nav><main style="flex:1;overflow-y:auto;scroll-behavior:smooth"><h1>Pane</h1><div style="height:1500px"></div><p>below</p><img loading="lazy" alt="" width="10" height="10" src="/pane-below.gif"><div style="height:900px"></div></main></body></html>`,
    "/from-svg": html("From svg", "<p>one</p>"),
    "/from-xlink": html("From xlink", "<p>two</p>"),
    "/slow": html("Slow", `<p>All the content is here.</p>${links("/plain")}<img alt="x" src="/never.png">`),
    "/data": html("Books", `<form><label>Title <input name="t"></label></form><script>fetch("/never.json")</script>`),
    "/spin": html("Spin", `<p>text</p>${later("for (;;);", 300)}`),
    "/hub": html("Hub", links("/spin", "/slow", "/data", "/gone")),
    // Two of them: each crawl that gets stuck has its own, so one can't be stopped by what the other asks for.
    ...Object.fromEntries([1, 2].map((i) => [`/hang-${i}`, html("Hang", `<nav><button aria-expanded="false">More</button></nav>${links(`/never-${i}`, "/logout", "/plain", "/tall", `http://127.0.0.1:${other}/`)}`)])),
    "/files": html("Files", links("/there.pdf", "/there.pdf", "/gone.pdf", "/page.pdf", "/no-head.zip", "/plain")),
    "/shelf": html("Shelf", links("/page.pdf", "/slashes.pdf", "/elsewhere.pdf", ...Array.from({ length: 12 }, (_, i) => `/private/${i + 3}.pdf`), "/plain", "/from-svg")),
    "/page.pdf": html("Sorry", "<p>That report has expired</p>"),
  };
  app = await serve((req, res, send, u) => {
    const p = u.pathname;
    asked.add(p);
    whenAsked[p]?.();
    if (req.headers.host.startsWith("localhost")) return send(302, "", { location: `http://127.0.0.1:${app}${req.url}` });
    if (pages[p]) return send(200, pages[p]);
    if (p.startsWith("/never")) return;
    if (p === "/auth/github") return send(302, "", { location: `http://127.0.0.1:${other}/oauth` });
    if (p.startsWith("/private")) return send(302, "", { location: `/login?next=${encodeURIComponent(p)}` });
    if (p.startsWith("/old/")) return send(302, "", { location: "/gone" });
    if (p === "/slashes.pdf") return send(302, "", { location: `http://127.0.0.1:${app}//` });
    if (p === "/elsewhere.pdf") return send(302, "", { location: `http://127.0.0.1:${other}/sign-in?state=1` });
    if (p === "//") return send(200, html("Two slashes", ""));
    if (p === "/there.pdf") return send(200, "%PDF-1.4", { "content-type": "application/pdf" });
    if (p === "/no-head.zip") return send(req.method === "HEAD" ? 405 : 200, "zip", { "content-type": "application/zip" });
    if (p.startsWith("/dl/")) return send(200, "a,b\n", { "content-type": "text/csv", "content-disposition": `attachment; filename="r.csv"` });
    if (p === "/api/data") return send(200, `{"a":1}`, { "content-type": "application/json" });
    if (p === "/api/gone") return send(404, `{"error":"not found"}`, { "content-type": "application/json" });
    if (p === "/events") return res.writeHead(200, { "content-type": "text/event-stream" }), res.write("data: hi\n\n");
    if (p === "/nocontent") return res.writeHead(204), res.end();
    if (p === "/base/" || p === "/base/one") return send(200, html("Based", links("/base/one", "/base/out", "/plain")));
    if (p === "/base/out") return send(302, "", { location: "/plain" });
    send(404, html("Nothing here", ""));
  });
  const routes = { "/": "Welcome", "/about": "About us", "/settings": "Settings" };
  single = await serve((req, res, send) =>
    send(200, html("App", `<nav>${links("/about", "/terms")}<button aria-expanded="false">Account</button></nav><p id="view"></p>
<script>document.getElementById("view").textContent = (${JSON.stringify(routes)})[location.pathname] ?? "Oops, no page at " + location.pathname</script>`)),
  );
  parts = await serve((req, res, send) =>
    send(200, `<!doctype html><html lang="en"><title>App</title><link rel="icon" href="data:,"><body><my-app></my-app><script>
customElements.define("my-app", class extends HTMLElement { connectedCallback() {
  this.attachShadow({ mode: "open" }).innerHTML = '<nav>${links("/about", "/terms")}<button aria-expanded="false">Account</button></nav><p></p>';
  setTimeout(() => { this.shadowRoot.querySelector("p").textContent = (${JSON.stringify(routes)})[location.pathname] ?? "Oops, no page at " + location.pathname; }, 300);
} })</script></body></html>`),
  );
  repo = makeRepo("qagaze-crawl-pages-");
});
after(() => {
  for (const s of servers) s.closeAllConnections(), s.close();
});

const turn = atMost(2); // browsers at a time
/**
 * Run `qagaze crawl` in a repo of its own (not spawnSync: the servers live in this process), with `cfg` as the config's
 * `crawl`: { code, out, dir, r, steps }, steps by path. `stopAt`: `qagaze stop` once the app is asked for that path.
 */
const crawlWith = ({ stopAt, ...cfg }, url, ...args) =>
  turn(async () => {
    const own = mkdtempSync(path.join(os.tmpdir(), "crawl-"));
    cpSync(repo.repo, own, { recursive: true });
    writeFileSync(path.join(own, "qagaze", "qa.config.json"), JSON.stringify({ ...repo.cfg(), crawl: cfg }));
    if (stopAt) whenAsked[stopAt] = () => execFile(process.execPath, [CLI, "stop", "latest"], { cwd: own });
    const { code, out } = await new Promise((resolve) =>
      execFile(process.execPath, [CLI, "crawl", "--url", url, ...args], { cwd: own, env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, out: stdout + stderr })),
    );
    const reports = path.join(own, "qagaze", "reports");
    const dir = path.join(reports, readlinkSync(path.join(reports, "latest")));
    const r = JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8"));
    return { code, out, dir, r, steps: Object.fromEntries(r.flows[0].steps.map((s) => [s.name.replace(/^\d+\. /, ""), s])) };
  });
const crawl = (url, ...args) => crawlWith({}, url, ...args);
const reasons = (r) => Object.fromEntries(r.crawl.skipped.map((s) => [s.url, s.reason]));
const urls = (r) => r.crawl.pages.map((p) => p.url);

// The crawls have nothing to do with each other, so they run side by side. The longest comes first.
describe("crawl pages", { concurrency: true }, () => {
  test("a page that hangs doesn't end the crawl, a slow image doesn't make a broken link, open data requests are named", opts, async () => {
    const { code, out, r, steps } = await crawl(`http://127.0.0.1:${app}`, "--start", "/hub");
    assert.equal(code, 1, out);
    const page = Object.fromEntries(r.crawl.pages.map((p) => [p.url, p]));
    assert.match(page["/spin"].error, /stopped responding/);
    assert.equal(steps["/spin"].status, "failed");
    assert.equal(steps["/spin"].screenshot, undefined);
    assert.match(r.flows[0].error, /1 broken link \(\/gone 404\); \/spin stopped responding/);
    assert.equal(page["/slow"].status, 200);
    assert.equal(steps["/slow"].status, "passed");
    assert.match(steps["/slow"].notes.join(), /still loading after 10 s: GET \/never\.png still pending/);
    assert.ok(page["/plain"], "the slow page's links are followed");
    assert.match(page["/data"].unsettled, /^GET \/never\.json still pending after \d s$/);
    assert.equal(steps["/data"].status, "passed");
  });

  test("links that are no page of the app are skipped steps; the pages around them stay clean", opts, async () => {
    const { code, out, dir, r, steps } = await crawl(`http://localhost:${app}`);
    assert.equal(code, 1, out);
    // Every link that ends on a 404 is a broken one, also through a redirect or when it answers with JSON.
    assert.deepEqual(r.crawl.brokenLinks, ["/gone", "/api/gone", "/old/1", "/old/2"].map((url) => ({ url, status: 404, from: "/" })));
    assert.match(r.flows[0].error, /^crawl: 4 broken links \(\/gone 404, \/api\/gone 404, \/old\/1 404, \/old\/2 404\)$/);

    // localhost → 127.0.0.1 is the same app: crawled there, not one page with a green gate.
    assert.equal(r.crawl.origin, `http://127.0.0.1:${app}`);
    assert.match(out, /note: +the start page redirected to http:\/\/127\.0\.0\.1:\d+: the crawl went on there/);
    assert.equal(r.crawl.pages[0].redirectedTo, undefined);

    // Links inside an SVG, href and xlink:href.
    for (const p of ["/svg", "/from-svg", "/from-xlink"]) assert.ok(urls(r).includes(p), p);
    assert.ok(!r.flows[0].steps.some((s) => /object/.test(s.name)));

    // Not a page: skipped, with nothing to judge and none of the last page's evidence.
    const why = reasons(r);
    assert.equal(why["/dl/1"], "not HTML (download)");
    assert.equal(why["/api/data"], "not HTML (application/json)");
    assert.equal(why["/nocontent"], "no content (204)");
    assert.equal(why["/auth/github"], "redirects to another site");
    assert.equal(why["/late"], "redirects to another site");
    for (const p of ["/dl/1", "/api/data", "/nocontent", "/auth/github", "/late", "/private/2"]) {
      assert.equal(steps[p].status, "skipped", p);
      assert.equal(steps[p].screenshot, undefined);
      assert.deepEqual([steps[p].console, steps[p].failedRequests], [[], []]);
    }
    assert.ok(r.crawl.external.some((x) => x.url === `http://127.0.0.1:${other}/oauth`));

    // One sign-in page, however many links lead to it and whatever its ?next= says.
    assert.match(r.crawl.pages.find((p) => p.url === "/private/1").redirectedTo, /^\/login\?next=/);
    assert.equal(why["/private/2"], "redirects to /login (already visited)");

    // The event stream /sse leaves open is cancelled between the pages, not in the next one.
    assert.equal(r.flows[0].steps[steps["/sse"].index].name.replace(/^\d+\. /, ""), "/plain");
    assert.deepEqual(steps["/plain"].failedRequests, []);
    // Nor do the pages after it get the 404 of the address that doesn't exist, asked for before the second page.
    assert.deepEqual([steps["/svg"].index, steps["/svg"].console, steps["/svg"].failedRequests], [2, [], []]);
    assert.equal(r.crawl.pages.find((p) => p.url === "/plain").failedRequests, 0);

    // Tall pages: the screens below the first, and what is left out.
    const tall = steps["/tall"];
    assert.equal(tall.screens.shown, 6);
    assert.ok(tall.screens.total > 6);
    assert.equal(tall.snaps.length, 5);
    assert.equal(tall.snaps[0].label, `screen 2 of ${tall.screens.total}`);
    for (const s of tall.snaps) assert.ok(existsSync(path.join(dir, s.screenshot)), s.screenshot);
    assert.ok(asked.has("/far-down.gif"), "scrolling down loads lazy images");
    assert.equal(tall.text.length, 10_000);
    assert.ok(tall.textLength > 12_000);
    assert.equal(steps["/plain"].screens, undefined);
    // A page that scrolls inside an element: the same, a screen of that element at a time.
    assert.deepEqual([steps["/pane"].screens, steps["/pane"].snaps.map((x) => x.label)], [{ shown: 3, total: 3 }, ["screen 2 of 3", "screen 3 of 3"]]);
    assert.ok(asked.has("/pane-below.gif"));
    const review = readFileSync(path.join(dir, "review.md"), "utf8");
    assert.match(review, /the screenshots stop at screen 6 of \d+/);
    assert.match(review, /page text \(results\.json\) cut at 10000 of \d+ characters/);
    // The table numbers a page like its step.
    assert.match(review, new RegExp(`\\| ${steps["/gone"].index} \\| /gone \\| 404 `));
  });

  test("a linked file is only asked for; one that's gone is a broken link", opts, async () => {
    const { code, out, r, steps } = await crawl(`http://127.0.0.1:${app}`, "--start", "/files", "--depth", "1");
    assert.equal(code, 1, out);
    assert.deepEqual(r.crawl.files, [{ url: "/there.pdf", from: "/files" }]);
    assert.deepEqual(r.crawl.brokenLinks, [{ url: "/gone.pdf", status: 404, from: "/files" }]);
    assert.deepEqual(urls(r).sort(), ["/files", "/gone.pdf", "/page.pdf", "/plain"], "a web page under a file's name is looked at");
    assert.deepEqual(reasons(r), { "/no-head.zip": "not HTML (file extension), not checked: HEAD answers 405" });
    assert.equal(steps["/there.pdf"], undefined);
    assert.equal(r.crawl.partial, undefined);
    const near = await crawl(`http://127.0.0.1:${app}`, "--start", "/files", "--depth", "0");
    assert.deepEqual(urls(near.r).sort(), ["/files", "/gone.pdf"], "dead files are found at any depth, pages aren't opened");
    assert.equal(reasons(near.r)["/page.pdf"], "depth limit (0)");
  });

  test("files that turn out to be web pages don't take the place of the pages", opts, async () => {
    const { code, out, r } = await crawl(`http://127.0.0.1:${app}`, "--start", "/shelf", "--max-pages", "4");
    assert.equal(code, 0, out);
    assert.deepEqual(urls(r), ["/shelf", "/plain", "/from-svg", "/page.pdf"], "the pages come first");
    assert.equal(reasons(r)["/private/3.pdf"], "redirects to /login");
    assert.equal(reasons(r)["/slashes.pdf"], "redirects to //", "an odd address doesn't end the crawl");
    assert.equal(reasons(r)["/elsewhere.pdf"], "redirects to another site");
    assert.deepEqual(r.crawl.external, [{ url: `http://127.0.0.1:${other}/sign-in`, from: "/shelf" }]);
    assert.equal(reasons(r)["/login"], "max pages (4)", "where the files lead to is one page more");
  });

  test("a single-page app's own 404 is reported although it answers 200; collapsed menus are named", opts, async () => {
    const { code, out, dir, r } = await crawl(`http://127.0.0.1:${single}`, "--start", "/", "--start", "/settings");
    assert.equal(code, 0, out);
    assert.deepEqual(r.crawl.pages.map((p) => [p.url, p.notFound ?? false, p.from]), [["/", false, null], ["/settings", false, null], ["/about", false, "/"], ["/terms", true, "/"]]);
    assert.deepEqual(r.crawl.menus, ["Account"]);
    assert.match(out, /crawl: +4 pages, 0 broken links, 1 answering 200 with the app's "not found" page/);
    assert.match(out, /1 collapsed menu was not opened \(Account\)/);
    assert.match(readFileSync(path.join(dir, "summary.md"), "utf8"), /Probably broken.*\n- \/terms \(linked from \/\)/);
    assert.match(readFileSync(path.join(dir, "report.html"), "utf8"), /probably a dead link/);
  });

  test("an app made of web components is read like any other", opts, async () => {
    const { code, out, r, steps } = await crawl(`http://127.0.0.1:${parts}`);
    assert.equal(code, 0, out);
    assert.deepEqual(r.crawl.pages.map((p) => [p.url, p.notFound ?? false]), [["/", false], ["/about", false], ["/terms", true]]);
    assert.deepEqual(r.crawl.menus, ["Account"]);
    assert.match(steps["/about"].text, /About us/, "also what comes a moment later");
    assert.doesNotMatch(out, /unfinished/);
  });

  test("where a crawl starts: a base path, a sign-in, another site, no page at all", opts, async () => {
    const site = `http://127.0.0.1:${app}`;
    const [base, one, signIn, elsewhere, data] = await Promise.all([
      crawl(`${site}/base`, "--depth", "1"),
      crawl(`${site}/base`, "--start", "/base/one", "--start", "/base/out"),
      crawl(site, "--start", "/private/9"),
      crawl(site, "--start", "/auth/github"),
      crawl(site, "--start", "/api/data"),
    ]);
    // http://host/base starts at /base/, not at the root of the host, and stays under it, redirects included.
    assert.equal(base.code, 0, base.out);
    assert.deepEqual(urls(base.r), ["/base/", "/base/one"]);
    assert.deepEqual(reasons(base.r), { "/plain": "outside /base", "/base/out": "redirects to /plain, outside /base" });
    // A start page that leaves it is still shown (a sign-in, often), and said.
    assert.deepEqual(urls(one.r), ["/base/one", "/base/out"]);
    assert.match(one.out, /start page \/base\/out redirected to \/plain/);

    assert.equal(signIn.code, 0, signIn.out);
    assert.match(signIn.out, /start page \/private\/9 redirected to \/login\?next=%2Fprivate%2F9: pages behind the sign-in were not crawled/);

    assert.equal(elsewhere.code, 1, elsewhere.out);
    assert.match(elsewhere.r.flows[0].error, new RegExp(`nothing was crawled: /auth/github: redirects to http://127.0.0.1:${other}, another site: pass --url`));

    assert.equal(data.code, 1, data.out);
    assert.match(data.r.flows[0].error, /nothing was crawled: \/api\/data: not HTML \(application\/json\)/);
  });

  test("a crawl that is stopped or runs out of time keeps its lists and names the pages it didn't reach", opts, async () => {
    const start = (i) => [`http://127.0.0.1:${app}`, "--start", `/hang-${i}`];
    const crawls = await Promise.all([crawlWith({ timeout: "10s" }, ...start(1)), crawlWith({ stopAt: "/never-2" }, ...start(2))]);
    for (const [n, { code, out, r }] of crawls.entries()) {
      const i = n + 1;
      assert.equal(code, 1, out);
      assert.match(out, /1 external, 4 skipped \(partial: the crawl didn't finish\)/);
      assert.deepEqual(urls(r), [`/hang-${i}`]);
      assert.deepEqual(reasons(r), { "/logout": "excluded", [`/never-${i}`]: "not finished: the crawl ended here", "/plain": "not reached: the crawl ended before it", "/tall": "not reached: the crawl ended before it" });
      assert.deepEqual([r.crawl.partial, r.crawl.menus, r.crawl.external], [true, ["More"], [{ url: `http://127.0.0.1:${other}/`, from: `/hang-${i}` }]]);
    }
  });
});
