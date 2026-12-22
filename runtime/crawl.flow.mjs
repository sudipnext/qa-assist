// Built-in flow for `qagaze crawl`. Shipped in the package and run by the same harness as a
// repo's flow scripts (src/harness.mjs), so every page gets the same evidence as a step: a
// viewport screenshot, URL, title, visible text, console errors and failed requests.
//
// Breadth-first over same-origin `a[href]` links from the start page, one step per page
// ("<n>. <path>"). Settings arrive as JSON in QA_CRAWL (set by src/crawl.mjs):
//   { start, depth, maxPages, settleMs, include: [re], exclude: [re], queryCap, ignoreRequests: [substr] }
// Not visited: other origins (listed in `external`), excluded / not-included paths, links past
// `depth` or `maxPages`, more than `queryCap` query variants of one path, non-HTML files, and
// `#` fragments (the hash is stripped, so they're the same page). A page that answers >= 400,
// can't load, or throws an uncaught error fails its step (soft: the crawl goes on) and the flow.
// A page that still looks unfinished after its requests settled (nothing in its main area, a spinner or
// skeleton, "Loading…") gets up to `settleMs` more, so late content is in the screenshot and the budgets;
// one that never finishes is noted and marked `unsettled`.
// The results go out as QA_EVENTs: `crawl-page` per page and one `crawl` event at the end.
import { flow, note, step, env } from "./qa.mjs";

const H = globalThis.__qaHost;
const S = JSON.parse(H.env.QA_CRAWL || "{}");
const DEPTH = Number.isInteger(S.depth) ? S.depth : 3;
const MAX_PAGES = Number.isInteger(S.maxPages) ? S.maxPages : 50;
const QUERY_CAP = Number.isInteger(S.queryCap) ? S.queryCap : 5;
const INCLUDE = (S.include ?? []).map((re) => new RegExp(re, "i"));
const EXCLUDE = (S.exclude ?? []).map((re) => new RegExp(re, "i"));
const IGNORE = S.ignoreRequests ?? [];
const NAV_TIMEOUT = Number(S.navTimeoutMs || 30_000);
const SETTLE_MS = Number.isInteger(S.settleMs) ? S.settleMs : 5_000;
const QUIET_MS = 400; // no DOM change for this long: the page stopped rendering
const NON_HTML = /\.(pdf|png|jpe?g|gif|svg|webp|avif|ico|bmp|zip|gz|tgz|tar|rar|7z|csv|tsv|xlsx?|docx?|pptx?|odt|ods|txt|json|xml|rss|atom|mp4|m4v|mov|webm|mp3|wav|ogg|woff2?|ttf|otf|eot|css|js|mjs|map|wasm|exe|dmg|apk)$/i;

class CrawlFailed extends Error {
  constructor(msg) {
    super(msg);
    this.name = "QaStepFailed"; // the runtime records it as a failed flow without a flow-error screenshot
  }
}

/** In the page, from the start of every document: when its DOM last changed. */
const WATCH_DOM = () => {
  window.__qaChanged = performance.now();
  new MutationObserver(() => (window.__qaChanged = performance.now())).observe(document, { childList: true, characterData: true, subtree: true });
};

/** In the page: why it looks unfinished ("nothing in the page's main area", …), "changing", or null when it's done. */
const unfinished = (quietMs) => {
  const visible = (el) => (el.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : el.getClientRects().length > 0) && el.getBoundingClientRect().height > 0;
  const main = [...document.querySelectorAll("main, [role=main]")].find(visible) ?? document.body;
  if (!main) return "no page body";
  const text = main.innerText ?? "";
  if (!text.trim() && ![...main.querySelectorAll("img, svg, canvas, video, iframe, input, button, textarea, select")].some(visible)) return "nothing in the page's main area";
  if ([...document.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow]), [class*="skeleton" i], [class*="spinner" i], [class*="shimmer" i]')].some(visible)) return "a loading indicator is still showing";
  const line = text.split("\n").map((l) => l.trim()).find((l) => /^(loading|please wait)\b.{0,40}(…|\.{3})$|^loading$/i.test(l));
  if (line) return `it still says "${line}"`;
  return performance.now() - (window.__qaChanged ?? 0) < quietMs ? "changing" : null;
};

/** Wait until the page looks finished, at most SETTLE_MS. Returns what still looked unfinished then, or null. */
async function settle(page) {
  const until = Date.now() + SETTLE_MS;
  for (;;) {
    const why = await page.evaluate(unfinished, QUIET_MS).catch(() => null);
    // Constant change alone (a ticker, a carousel) isn't a loading state.
    if (!why || Date.now() >= until) return why === "changing" ? null : why;
    await page.waitForTimeout(100);
  }
}

export default flow("Crawl", async ({ page }) => {
  await page.addInitScript(WATCH_DOM);
  const origin = new URL(env.baseUrl).origin;
  const where = (u) => {
    const x = new URL(u);
    return x.origin === origin ? x.pathname + x.search : x.href;
  };

  const pages = [];
  const brokenLinks = [];
  const external = new Map(); // url -> { url, from }
  const skipped = new Map(); // url -> { url, from, reason }
  const queued = new Set(); // normalized absolute URLs already queued or decided on
  const visited = new Set(); // normalized absolute URLs loaded (incl. redirect targets)
  const queries = new Map(); // pathname -> Set of query strings queued
  const queue = [];

  const skip = (url, from, reason) => {
    if (!skipped.has(url)) skipped.set(url, { url, from, reason });
  };
  /** A link found on `from` (absolute URL, or null for the start page), at crawl depth `depth`. */
  const consider = (href, from, depth) => {
    let u;
    try {
      u = new URL(href, from ?? env.baseUrl);
    } catch {
      return;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return; // mailto:, tel:, javascript:
    u.hash = "";
    const key = u.href;
    const fromPath = from ? where(from) : null;
    if (u.origin !== origin) {
      if (!external.has(key)) external.set(key, { url: key, from: fromPath });
      return;
    }
    if (queued.has(key) || visited.has(key)) return;
    queued.add(key);
    const p = u.pathname + u.search;
    if (from && EXCLUDE.some((re) => re.test(p))) return skip(p, fromPath, "excluded");
    if (from && INCLUDE.length && !INCLUDE.some((re) => re.test(p))) return skip(p, fromPath, "not included");
    if (NON_HTML.test(u.pathname)) return skip(p, fromPath, "not HTML (file extension)");
    if (u.search) {
      const seen = queries.get(u.pathname) ?? new Set();
      queries.set(u.pathname, seen);
      if (seen.size >= QUERY_CAP) return skip(p, fromPath, `query cap (${QUERY_CAP} per path)`);
      seen.add(u.search);
    }
    if (depth > DEPTH) return skip(p, fromPath, `depth limit (${DEPTH})`);
    queue.push({ url: key, from: fromPath, depth });
  };

  // Per-page problems, gathered beside the runtime's own per-step evidence.
  let cur = null;
  page.on("pageerror", (e) => cur?.pageErrors.push(String(e?.message ?? e).split("\n")[0].slice(0, 300)));
  page.on("console", (m) => {
    if (cur && m.type() === "error") cur.consoleErrors++;
  });
  const ignored = (url) => IGNORE.some((s) => url.includes(s));
  page.on("response", (r) => {
    if (!cur || r.status() < 400 || ignored(r.url())) return;
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) return; // the page itself
    cur.failedRequests++;
  });
  page.on("requestfailed", (r) => {
    if (!cur || ignored(r.url()) || (r.isNavigationRequest() && r.frame() === page.mainFrame())) return;
    cur.failedRequests++;
  });

  consider(S.start || "/", null, 0);
  let n = 0;
  try {
    while (queue.length) {
      const item = queue.shift();
      if (visited.has(item.url)) continue; // reached earlier through a redirect
      if (pages.length >= MAX_PAGES) {
        for (const q of [item, ...queue]) if (!visited.has(q.url)) skip(where(q.url), q.from, `max pages (${MAX_PAGES})`);
        queue.length = 0;
        break;
      }
      visited.add(item.url);
      const rec = { url: where(item.url), status: null, from: item.from, depth: item.depth };
      cur = { pageErrors: [], consoleErrors: 0, failedRequests: 0 };
      let links = [];
      let notHtml = null;
      await step(
        `${++n}. ${rec.url}`,
        async () => {
          let res;
          try {
            res = await page.goto(item.url, { waitUntil: "load", timeout: NAV_TIMEOUT });
          } catch (e) {
            const msg = String(e?.message ?? e).split("\n")[0];
            if (/Download is starting/i.test(msg)) {
              notHtml = "not HTML (download)";
              return;
            }
            rec.status = 0;
            rec.error = msg.slice(0, 300);
            throw new Error(`${rec.url} did not load: ${rec.error}`);
          }
          rec.status = res?.status() ?? null;
          const finalUrl = new URL(page.url());
          finalUrl.hash = "";
          if (finalUrl.href !== item.url) {
            rec.redirectedTo = where(finalUrl.href);
            visited.add(finalUrl.href);
          }
          const type = res?.headers()["content-type"] ?? "";
          if (type && !/html/i.test(type)) {
            notHtml = `not HTML (${type.split(";")[0].trim()})`;
            return;
          }
          // Let the page's own requests (fetch/XHR) settle so their failures land on this page.
          await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
          const still = SETTLE_MS > 0 && (rec.status == null || rec.status < 400) ? await settle(page) : null;
          if (still) {
            rec.unsettled = still;
            note(`${rec.url} still looked unfinished ${Math.round(SETTLE_MS / 1000)} s after its requests settled: ${still}`);
          }
          if (finalUrl.origin === origin && (rec.status == null || rec.status < 400))
            links = await page.$$eval("a[href]", (as) => as.map((a) => a.href)).catch(() => []);
          const problems = [];
          if (rec.status >= 400) problems.push(`HTTP ${rec.status}${item.from ? ` (linked from ${item.from})` : ""}`);
          if (cur.pageErrors.length) problems.push(`uncaught page error: ${cur.pageErrors[0]}`);
          if (problems.length) throw new Error(`${rec.url}: ${problems.join("; ")}`);
        },
        { soft: true, expect: "The page renders its content: no error page, blank screen or broken layout" },
      );
      if (notHtml) {
        skip(rec.url, rec.from, notHtml);
        cur = null;
        continue;
      }
      if (cur.pageErrors.length) rec.pageErrors = cur.pageErrors.slice(0, 5);
      rec.consoleErrors = cur.consoleErrors;
      rec.failedRequests = cur.failedRequests;
      cur = null;
      pages.push(rec);
      H.emit("crawl-page", { page: rec });
      if ((rec.status >= 400 || rec.status === 0) && rec.from) brokenLinks.push({ url: rec.url, status: rec.status, from: rec.from });
      for (const href of links) consider(href, page.url(), item.depth + 1);
    }
  } finally {
    H.emit("crawl", {
      settings: { start: S.start || "/", depth: DEPTH, maxPages: MAX_PAGES, settleMs: SETTLE_MS, include: S.include ?? [], exclude: S.exclude ?? [], queryCap: QUERY_CAP },
      pages,
      brokenLinks,
      external: [...external.values()],
      skipped: [...skipped.values()],
    });
  }

  const bad = pages.filter((p) => p.status >= 400 || p.status === 0 || p.pageErrors?.length);
  if (bad.length) {
    const parts = [];
    if (brokenLinks.length) parts.push(`${brokenLinks.length} broken link${brokenLinks.length > 1 ? "s" : ""} (${brokenLinks.map((b) => `${b.url} ${b.status || "failed"}`).join(", ")})`);
    const startBad = bad.filter((p) => !p.from && (p.status >= 400 || p.status === 0));
    if (startBad.length) parts.push(`start page ${startBad[0].url} answered ${startBad[0].status || "nothing"}`);
    const errs = bad.filter((p) => p.pageErrors?.length);
    if (errs.length) parts.push(`uncaught page errors on ${errs.map((p) => p.url).join(", ")}`);
    throw new CrawlFailed(`crawl: ${parts.join("; ")}`);
  }
});
