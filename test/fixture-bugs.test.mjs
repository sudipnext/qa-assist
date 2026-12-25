// The switchable bugs planted in test/fixtures/app/server.mjs (env FIXTURE_BUGS): each one shows up
// in plain HTTP when it's on, and the crawl pages are clean when FIXTURE_BUGS is unset. A browser
// pass (skipped without Chromium) checks the runtime-only ones: the thrown error, the 500 fetch,
// LCP on the slow page and CLS on the shifting one.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser } from "../src/util.mjs";
import "./helpers.mjs"; // its temp folder

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, "fixtures", "app", "server.mjs");
const ALL = "broken-link, console-error,api-500,unlabelled-input,missing-alt,slow-page,layout-shift";
const SITE = ["/about", "/pricing", "/blog", "/blog/hello-week", "/contact", "/help"];

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

/** Starts the fixture app with FIXTURE_BUGS=bugs (undefined = unset); resolves to { base, proc, stderr }. */
async function startApp(bugs) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port) };
  delete env.FIXTURE_BUGS;
  if (bugs !== undefined) env.FIXTURE_BUGS = bugs;
  const proc = spawn(process.execPath, [SERVER], { env, stdio: ["ignore", "ignore", "pipe"] });
  const app = { base: `http://127.0.0.1:${port}`, proc, stderr: "" };
  proc.stderr.on("data", (d) => (app.stderr += d));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${app.base}/healthz`)).ok) return app;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  proc.kill();
  throw new Error(`fixture app didn't start: ${app.stderr}`);
}

const get = async (app, p) => {
  const r = await fetch(app.base + p, { redirect: "manual" });
  return { status: r.status, headers: r.headers, body: await r.text() };
};
const hrefs = (html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
const imgs = (html) => [...html.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
/** Inputs that are neither wrapped in a <label> nor named by aria-label/aria-labelledby/id+for. */
const unlabelled = (html) => {
  const out = [];
  for (const m of html.matchAll(/<(input|textarea|select)\b[^>]*>/g)) {
    const tag = m[0];
    if (/type="(hidden|submit|button)"/.test(tag) || /aria-label(ledby)?=/.test(tag)) continue;
    const id = tag.match(/id="([^"]+)"/)?.[1];
    if (id && html.includes(`for="${id}"`)) continue;
    const before = html.slice(0, m.index);
    if (before.lastIndexOf("<label") > before.lastIndexOf("</label>")) continue;
    out.push(tag);
  }
  return out;
};

let clean, buggy, single;
before(async () => {
  [clean, buggy, single] = await Promise.all([startApp(undefined), startApp(ALL), startApp("missing-alt")]);
});
after(() => [clean, buggy, single].forEach((a) => a?.proc.kill()));

test("home links the crawl site, an external origin and /logout", async () => {
  const home = await get(clean, "/");
  assert.equal(home.status, 200);
  const links = hrefs(home.body);
  for (const p of ["/about", "/pricing", "/blog", "/contact", "/help", "/logout", "https://example.com/"]) assert.ok(links.includes(p), `home links ${p}`);
  // Existing flows assert exactly one heading and one "Sign in" link on /.
  assert.equal(home.body.match(/<h[1-6]\b/g).length, 1);
  assert.equal(home.body.match(/>Sign in</g).length, 1);
  assert.doesNotMatch(home.body, /pricing</i, "test/fixtures/pw/soft.mjs needs no visible \"Pricing\" on /");
  const out = await get(clean, "/logout");
  assert.equal(out.status, 303);
  assert.match(out.headers.get("set-cookie"), /sid=;.*Max-Age=0/);
});

test("FIXTURE_BUGS unset: every internal link resolves and the pages are clean", async () => {
  const seen = new Set(["/"]);
  const queue = ["/"];
  while (queue.length) {
    const p = queue.shift();
    const r = await get(clean, p);
    if (p === "/dashboard" || p === "/logout") {
      assert.equal(r.status, 303, p); // needs login / signs out
      continue;
    }
    assert.equal(r.status, 200, `${p} -> ${r.status}`);
    assert.deepEqual(imgs(r.body).filter((t) => !/\balt=/.test(t)), [], `${p} images have alt`);
    assert.deepEqual(unlabelled(r.body), [], `${p} inputs are labelled`);
    for (const h of hrefs(r.body)) if (h.startsWith("/") && !seen.has(h)) seen.add(h), queue.push(h);
  }
  for (const p of SITE) assert.ok(seen.has(p), `crawl reaches ${p}`);
  assert.ok(!seen.has("/careers"));

  const plans = await get(clean, "/api/plans");
  assert.equal(plans.status, 200);
  assert.deepEqual(JSON.parse(plans.body).map((p) => p.name), ["Free", "Team"]);
  assert.match((await get(clean, "/blog")).body, /const posts = \["hello-week"\]/);
  const help = (await get(clean, "/help")).body;
  assert.match(help, /<div id="content"><h1[^>]*>Help centre/, "help content is in the HTML");
  assert.doesNotMatch(help, /setTimeout/);
  const post = (await get(clean, "/blog/hello-week")).body;
  assert.ok(post.indexOf('id="banner"') < post.indexOf("<article"), "banner is in the HTML above the article");
  assert.doesNotMatch(post, /insertAdjacentHTML/);
  assert.equal(clean.stderr, "");
});

test("broken-link: the home nav links /careers, which is a 404", async () => {
  const home = await get(buggy, "/");
  assert.ok(hrefs(home.body).includes("/careers"));
  assert.equal((await get(buggy, "/careers")).status, 404);
});

test("console-error: /blog's inline script reads .length of undefined", async () => {
  assert.match((await get(buggy, "/blog")).body, /const posts = undefined; document\.getElementById\("count"\)\.textContent = posts\.length/);
});

test("api-500: /pricing fetches /api/plans, which returns 500", async () => {
  assert.match((await get(buggy, "/pricing")).body, /fetch\("\/api\/plans"\)/);
  const r = await get(buggy, "/api/plans");
  assert.equal(r.status, 500);
  assert.match(r.body, /unavailable/);
});

test("unlabelled-input: /contact has a phone input with no label", async () => {
  const bad = unlabelled((await get(buggy, "/contact")).body);
  assert.equal(bad.length, 1);
  assert.match(bad[0], /name="phone"/);
});

test("missing-alt: /about's team image has no alt", async () => {
  const [img] = imgs((await get(buggy, "/about")).body);
  assert.match(img, /team\.svg/);
  assert.doesNotMatch(img, /\balt=/);
  const svg = await get(buggy, "/static/team.svg");
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
});

test("slow-page: /help ships an empty main and fills it after 3.5 s", async () => {
  const help = (await get(buggy, "/help")).body;
  assert.match(help, /<div id="content"><\/div>/);
  assert.match(help, /setTimeout\([^]*Help centre[^]*, 3500\)/);
});

test("layout-shift: /blog/hello-week inserts the banner above the article after load", async () => {
  const post = (await get(buggy, "/blog/hello-week")).body;
  assert.ok(post.indexOf("<article") < post.indexOf('id=\\"banner\\"'), "banner only appears in the script");
  assert.match(post, /const shift = [^]*insertAdjacentHTML\("afterbegin"[^]*addEventListener\("load"[^]*shift\)/);
});

test("bugs are independent: FIXTURE_BUGS=missing-alt only touches /about", async () => {
  assert.doesNotMatch(imgs((await get(single, "/about")).body)[0], /\balt=/);
  assert.ok(!hrefs((await get(single, "/")).body).includes("/careers"));
  assert.equal((await get(single, "/api/plans")).status, 200);
  assert.deepEqual(unlabelled((await get(single, "/contact")).body), []);
});

test("an unknown bug name is reported on stderr", async () => {
  const app = await startApp("missing-alt,nope");
  try {
    assert.match(app.stderr, /unknown FIXTURE_BUGS entry "nope"/);
  } finally {
    app.proc.kill();
  }
});

// ---- browser: what only shows at runtime ----
const bundled = await playwrightChromium();
const system = bundled ? null : findBrowser({});

/**
 * Opens base+p, waits waitMs and returns { errors, failed, lcp, cls }. With `bug` it waits on until that says the bug is
 * there: how long a page takes to paint depends on what else the machine does.
 */
async function measure(browser, base, p, waitMs, bug = () => true) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  const failed = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => r.status() >= 400 && failed.push(`${r.status()} ${new URL(r.url()).pathname}`));
  await page.goto(base + p, { waitUntil: "load" });
  await page.evaluate(() => {
    const m = (window.__measured = { lcp: 0, cls: 0 });
    new PerformanceObserver((l) => l.getEntries().forEach((e) => (m.lcp = e.startTime))).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((l) => l.getEntries().forEach((e) => !e.hadRecentInput && (m.cls += e.value))).observe({ type: "layout-shift", buffered: true });
  });
  await page.waitForTimeout(waitMs);
  const read = async () => ({ errors, failed, ...(await page.evaluate(() => window.__measured)) });
  const until = Date.now() + 20_000;
  let seen = await read();
  while (!bug(seen) && Date.now() < until) {
    await page.waitForTimeout(100);
    seen = await read();
  }
  await page.close();
  return seen;
}

test("browser: the runtime bugs show up, and not when FIXTURE_BUGS is unset", { skip: !bundled && !system && "no Chromium installed", timeout: 60_000 }, async () => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ headless: true, ...(system ? { executablePath: system } : {}) });
  try {
    const run = (app, bugs = []) =>
      Promise.all([measure(browser, app.base, "/blog", 300, bugs[0]), measure(browser, app.base, "/pricing", 500, bugs[1]), measure(browser, app.base, "/help", 4000, bugs[2]), measure(browser, app.base, "/blog/hello-week", 1000, bugs[3])]);
    const bugs = [(m) => m.errors.length, (m) => m.failed.length, (m) => m.lcp > 2500, (m) => m.cls > 0];
    const [[blogB, pricingB, helpB, postB], [blogC, pricingC, helpC, postC]] = await Promise.all([run(buggy, bugs), run(clean)]);

    assert.equal(blogB.errors.length, 1);
    assert.match(blogB.errors[0], /length/);
    assert.deepEqual(pricingB.failed, ["500 /api/plans"]);
    assert.ok(helpB.lcp > 2500, `slow LCP ${helpB.lcp}`);
    assert.ok(postB.cls > 0.15, `CLS ${postB.cls}`); // margin over the 0.1 budget

    assert.deepEqual([...blogC.errors, ...pricingC.errors, ...helpC.errors, ...postC.errors], []);
    assert.deepEqual([...blogC.failed, ...pricingC.failed, ...helpC.failed, ...postC.failed], []);
    assert.ok(helpC.lcp > 0 && helpC.lcp < 2500, `clean LCP ${helpC.lcp}`);
    assert.ok(postC.cls < 0.1, `clean CLS ${postC.cls}`);
  } finally {
    await browser.close();
  }
});
