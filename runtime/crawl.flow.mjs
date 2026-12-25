// Built-in flow for `qagaze crawl`. Shipped in the package and run by the same harness as a
// repo's flow scripts (src/harness.mjs), so every page gets the same evidence as a step: a
// screenshot of each screen of it, URL, title, visible text, console errors and failed requests.
//
// Breadth-first over same-origin links from the start page(s), one step per page ("<n>. <path>").
// Settings arrive as JSON in QA_CRAWL (crawlSettings() in src/crawl.mjs):
//   { start: path or [path], depth, maxPages, settleMs, include: [re], exclude: [re] }
// Not visited: other origins (listed in `external`), paths outside baseUrl's own, excluded /
// not-included paths, links past `depth` or `maxPages`, more than QUERY_CAP query variants of one
// path, and `#` fragments (the hash is stripped, so they're the same page).
// Files (by extension) aren't opened, only asked for with HEAD, and listed in `files`. One that doesn't
// answer, or answers with an error or a web page, is opened like a page: that says whether the link is broken.
// A link that turns out to be no page to judge (a download, JSON, "no content", a redirect to another
// site, out of baseUrl's own path or to a page already seen) has its step skipped, with no evidence.
// A page that answers >= 400, can't load, stops responding or throws an uncaught error fails its step
// (soft: the crawl goes on) and the flow; so does a crawl that saw no page at all.
// A page that still looks unfinished after its requests settled (nothing in its main area, a spinner or
// skeleton, "Loading…") gets up to `settleMs` more, so late content is in the screenshot and the budgets;
// one that never finishes, or still waits for data, is noted and marked `unsettled`.
// A page that shows the same text as an address that doesn't exist is marked `notFound` (not a failure).
// The results go out as `crawl` QA_EVENTs, one per page with the page and what was new on it: a crawl that is
// cut short has lost nothing. crawlFromEvents() in src/crawl.mjs puts them together.
import { flow, ignored, note, replacePage, skip as skipStep, step, env } from "./qa.mjs";

const H = globalThis.__qaHost;
const { start: START, depth: DEPTH, maxPages: MAX_PAGES, settleMs: SETTLE_MS, include, exclude } = JSON.parse(H.env.QA_CRAWL);
const INCLUDE = include.map((re) => new RegExp(re, "i"));
const EXCLUDE = exclude.map((re) => new RegExp(re, "i"));
const QUERY_CAP = 5;
const FILES_CAP = MAX_PAGES * 2; // files asked for
const NAV_TIMEOUT = 30_000;
const LOAD_MS = 10_000; // images, embeds and trackers may take this long after the HTML arrived
const FROZEN_MS = 10_000; // no answer from the page for this long: a script blocks it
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
  // Web components keep their text in a shadow DOM, which innerText and the observer above don't see.
  const all = window.__qaFind ?? ((root, css) => [...root.querySelectorAll(css)]);
  const parts = (window.__qaShadow?.(main) ?? []).map(([, t]) => t).join("\n");
  if (parts !== (window.__qaParts ?? "")) {
    window.__qaParts = parts;
    window.__qaChanged = performance.now();
  }
  const text = `${main.innerText ?? ""}\n${parts}`;
  if (!text.trim() && !all(main, "img, svg, canvas, video, iframe, input, button, textarea, select").some(visible)) return "nothing in the page's main area";
  if (all(document, '[aria-busy="true"], [role="progressbar"]:not([aria-valuenow]), [class*="skeleton" i], [class*="spinner" i], [class*="shimmer" i]').some(visible)) return "a loading indicator is still showing";
  const line = text.split("\n").map((l) => l.trim()).find((l) => /^(loading|please wait)\b.{0,40}(…|\.{3})$|^loading$/i.test(l));
  if (line) return `it still says "${line}"`;
  return performance.now() - (window.__qaChanged ?? 0) < quietMs ? "changing" : null;
};

/** In the page: its text, whether it asks for a password, and the collapsed menus in its navigation. */
const look = () => {
  const all = window.__qaFind ?? ((root, css) => [...root.querySelectorAll(css)]); // in web components too
  const linked = (el) => el?.querySelector("a[href]"); // its links are in the page already, only hidden
  const collapsed = all(document, ':is(nav, aside, header, [data-sidebar]) [aria-expanded="false"]:not(input, select, [role=combobox], [aria-haspopup=dialog])').filter(
    (el) => el.getClientRects().length && !linked(el.getRootNode().getElementById(el.getAttribute("aria-controls"))) && !linked(el.nextElementSibling),
  );
  return {
    text: [document.body?.innerText ?? "", ...(window.__qaShadow?.(document.documentElement) ?? []).map(([, t]) => t)].join(" ").replace(/\s+/g, " ").trim(),
    password: all(document, "input[type=password]").length > 0,
    menus: collapsed.map((el) => (el.getAttribute("aria-label") || el.innerText || "").trim().split("\n")[0].slice(0, 40) || "unnamed"),
  };
};

/** In the page: the addresses of these <a> elements. Not `a.href`, which is an object for a link inside an SVG. */
const addresses = (links) =>
  links.flatMap((a) => {
    try {
      return new URL(a.getAttribute("href") ?? a.getAttributeNS("http://www.w3.org/1999/xlink", "href"), a.baseURI).href;
    } catch {
      return [];
    }
  });

const FROZEN = "the page stopped responding (a script blocks it)";
class Frozen extends Error {}
/** The promise's value, or Frozen when it takes over FROZEN_MS: calls into a page whose script never ends would wait for ever. */
function orFrozen(promise) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Frozen(FROZEN)), FROZEN_MS)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
/** Run `fn` in the page; null when it can't run (the page is navigating). */
const inPage = (page, fn, arg) => orFrozen(page.evaluate(fn, arg).catch(() => null));

/** Wait until the page looks finished, at most SETTLE_MS. Returns what still looked unfinished then, or null. */
async function settle(page) {
  const until = Date.now() + SETTLE_MS;
  for (;;) {
    const why = await inPage(page, unfinished, QUIET_MS);
    // Constant change alone (a ticker, a carousel) isn't a loading state.
    if (!why || Date.now() >= until) return why === "changing" ? null : why;
    await page.waitForTimeout(100);
  }
}

/** The host and port of a URL, with the names of one server made equal: www. or not, localhost or its address. */
const server = (u) => `${u.hostname.replace(/^www\./, "").replace(/^(127\.0\.0\.1|\[::1\])$/, "localhost")}:${u.port}`;

/** The path of a page after a redirect, without the query parameters that say where to go back to (/login?next=/asked). */
function withoutReturn(u, asked) {
  const x = new URL(u);
  const back = asked.replace(/\?.*$/, "");
  for (const [k, v] of [...x.searchParams]) if (v.includes(back)) x.searchParams.delete(k);
  return x.pathname + x.search;
}

export default flow("Crawl", async ({ page: first, context }) => {
  let page = first; // replaced when a script blocks it
  await context.addInitScript(WATCH_DOM);
  let origin = new URL(env.baseUrl).origin;
  const own = new Set([origin]); // the app's origins: two when the start page redirects to its other address
  const base = new URL(env.baseUrl).pathname.replace(/\/+$/, ""); // "/app" for http://host/app: the rest of the host is another site
  const inBase = (u) => `${u.pathname}/`.startsWith(`${base}/`);
  /** Path and query of a page of the app, the whole address of any other. */
  const where = (u) => {
    const x = new URL(u);
    return own.has(x.origin) ? x.pathname + x.search : x.href;
  };

  const pages = [];
  const known = new Set(); // paths already queued or decided on
  const visited = new Set(); // paths loaded (incl. redirect targets)
  const external = new Set(); // addresses on other sites
  const menus = new Set(); // names of the collapsed menus seen in the pages' navigation
  const queries = new Map(); // pathname -> Set of query strings queued
  const queue = []; // { url (a path), from, depth }
  const files = []; // the same, for links to files that weren't asked for yet
  let asked = 0; // files asked for

  let news = {}; // for the next `crawl` event: { external, skipped, menus, queued, visited, files }, each a list
  const tell = (list, item) => (news[list] ??= []).push(item);
  /** Add to a set, and tell when it's new. */
  const add = (set, key, list, item = key) => set.has(key) || (set.add(key), tell(list, item));
  const send = (page) => {
    H.emit("crawl", { page, ...news, ...(own.size > 1 ? { origin } : {}) });
    news = {};
  };
  let firstSkip; // why nothing was crawled, when it comes to that
  const skip = (url, from, reason) => {
    firstSkip ??= `${url}: ${reason}`;
    tell("skipped", { url, from, reason });
  };
  /** A link found on the page `from` (null: a start page), at crawl depth `depth`. */
  const consider = (href, from, depth) => {
    const u = new URL(href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return; // mailto:, tel:, javascript:
    u.hash = "";
    if (!own.has(u.origin)) return void add(external, u.href, "external", { url: u.href, from });
    const p = u.pathname + u.search;
    if (known.has(p) || visited.has(p)) return;
    known.add(p);
    if (from && !inBase(u)) return skip(p, from, `outside ${base}`);
    if (from && EXCLUDE.some((re) => re.test(p))) return skip(p, from, "excluded");
    if (from && INCLUDE.length && !INCLUDE.some((re) => re.test(p))) return skip(p, from, "not included");
    if (NON_HTML.test(u.pathname)) {
      if (!from) return skip(p, from, "not HTML (file extension)");
      if (files.length + asked >= FILES_CAP) return skip(p, from, `not HTML (file extension), not checked: over ${FILES_CAP} files`);
      files.push({ url: p, from, depth });
      return tell("queued", { url: p, from });
    }
    if (u.search) {
      const seen = queries.get(u.pathname) ?? new Set();
      queries.set(u.pathname, seen);
      if (seen.size >= QUERY_CAP) return skip(p, from, `query cap (${QUERY_CAP} per path)`);
      seen.add(u.search);
    }
    if (depth > DEPTH) return skip(p, from, `depth limit (${DEPTH})`);
    queue.push({ url: p, from, depth });
    tell("queued", { url: p, from });
  };

  // The page being crawled. What it logs and requests is in its step's evidence.
  let pageErrors = [];
  let answered = null; // HTTP status of the page itself, also when goto() throws
  const waiting = new Map(); // requests without an answer yet -> when they started
  const watch = (page) => {
    page.on("pageerror", (e) => pageErrors.push(String(e?.message ?? e).split("\n")[0].slice(0, 300)));
    page.on("request", (r) => {
      if (!ignored(r.url())) waiting.set(r, Date.now());
    });
    page.on("response", (r) => {
      waiting.delete(r.request());
      if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) answered = r.status();
    });
    page.on("requestfailed", (r) => waiting.delete(r));
  };
  watch(page);
  const freshPage = async () => watch((page = await replacePage()));

  /** "GET /api/items still pending after 5 s" for the first request (of these types) without an answer, or null. */
  const pending = (types = /./) => {
    const [r, since] = [...waiting].find(([r, since]) => Date.now() - since > 4_000 && types.test(r.resourceType())) ?? [];
    return r ? `${r.method()} ${where(r.url()).replace(/\?.*$/, "")} still pending after ${Math.round((Date.now() - since) / 1000)} s` : null;
  };
  /** Wait for the page's requests, then for late content. Returns why it still looks unfinished, or null. */
  const arrive = async (say) => {
    // One slow image or tracker doesn't make a page that is on screen a broken one.
    if (await page.waitForLoadState("load", { timeout: LOAD_MS }).then(() => true, () => false))
      // Let the page's own requests (fetch/XHR) settle so their failures land on this page.
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    else say(`something on the page was still loading after ${LOAD_MS / 1000} s${pending() ? `: ${pending()}` : ""}`);
    const still = SETTLE_MS > 0 && (answered == null || answered < 400) ? await settle(page) : null;
    if (still) say(`still looked unfinished ${Math.round(SETTLE_MS / 1000)} s after its requests settled: ${still}`);
    const data = pending(/^(xhr|fetch)$/);
    if (data) say(data);
    return still ?? data;
  };

  /** Ask for the files the last page linked to, a few at a time. A dead download is a broken link too. */
  const askFiles = async () => {
    while (files.length) {
      const some = files.splice(0, 5);
      asked += some.length;
      const answers = await Promise.all(some.map((f) => context.request.head(origin + f.url, { timeout: 5_000 }).catch(() => null)));
      for (const [i, f] of some.entries()) {
        const status = answers[i]?.status() ?? 0;
        if (status === 405 || status === 501) skip(f.url, f.from, `not HTML (file extension), not checked: HEAD answers ${status}`);
        else if (!status || status >= 400) queue.unshift(f); // before other pages: the limit may be near
        else if (!/html/i.test(answers[i].headers()["content-type"] ?? "")) {
          add(visited, f.url, "visited");
          tell("files", { url: f.url, from: f.from });
        } else {
          // A web page. The address itself comes after the other pages; where it leads to is a page like any other.
          const to = new URL(answers[i].url());
          const here = own.has(to.origin);
          const target = here ? withoutReturn(to, f.url) : to.origin + to.pathname; // a sign-in's query is different every time
          if (target === f.url && f.depth > DEPTH) skip(f.url, f.from, `depth limit (${DEPTH})`);
          else if (target === f.url) queue.push(f);
          else {
            skip(f.url, f.from, here ? `redirects to ${target}` : "redirects to another site");
            consider(here ? to.origin + target : target, f.from, f.depth);
          }
        }
      }
      send();
    }
  };

  // What the app shows for an address that doesn't exist: a single-page app answers 200 for those too.
  // null when that says nothing: it goes to another page, asks for a password or looks like the start page.
  let startText;
  let unknown; // { path, text }; undefined until asked for
  const askUnknown = async () => {
    const p = new URL(env.url(`/__qagaze-${Math.random().toString(36).slice(2, 10)}`)).pathname;
    try {
      await page.goto(origin + p, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      const still = await arrive(() => {});
      const seen = await inPage(page, look);
      return !still && seen?.text && !seen.password && seen.text !== startText && where(page.url()).replace(/\/$/, "") === p ? { path: p, text: seen.text } : null;
    } catch {
      return null;
    }
  };

  // http://host/app starts at /app/. A start that already has the base path stays as it is.
  for (const p of [START].flat()) consider(base && (p === base || p.startsWith(`${base}/`)) ? origin + p : env.url(p), null, 0);
  let n = 0;
  send(); // the start pages are known, also when the first one never finishes
  while (queue.length) {
    const item = queue.shift();
    if (visited.has(item.url)) continue; // reached earlier through a redirect
    // Links that turn out to be no page don't use up the limit, but they do count towards twice that.
    if (pages.length >= MAX_PAGES || n >= MAX_PAGES * 2) {
      const limit = pages.length >= MAX_PAGES ? `max pages (${MAX_PAGES})` : `max pages (${MAX_PAGES}): ${n} links opened, most of them no page`;
      for (const q of [item, ...queue]) if (!visited.has(q.url)) skip(q.url, q.from, limit);
      break;
    }
    if (n && unknown === undefined) unknown = await askUnknown();
    add(visited, item.url, "visited");
    // Leave the last page first: the requests this cancels, and its picture, aren't the next page's.
    await orFrozen(page.goto("about:blank")).catch(async (e) => {
      const last = pages.at(-1);
      if (e instanceof Frozen && last?.step === n) send(Object.assign(last, { error: FROZEN })); // only since its step ended: say it again
      await freshPage();
    });
    waiting.clear();
    answered = null;
    const rec = { step: ++n, url: item.url, status: null, from: item.from, depth: item.depth };
    pageErrors = [];
    let links = [];
    let noPage = null; // why this link isn't a page to judge
    const leave = (reason) => skipStep((noPage = reason));
    let at = item.url;
    /** After a navigation: leave when the browser is on another site or on a page seen before, else note a redirect. */
    const landed = () => {
      const u = new URL(page.url());
      if (!own.has(u.origin)) {
        if (item.from || server(u) !== server(new URL(origin))) {
          const site = u.origin + u.pathname; // a sign-in's query is different every time
          add(external, site, "external", { url: site, from: item.from });
          leave(item.from ? "redirects to another site" : `redirects to ${u.origin}, another site: pass --url ${u.origin} if that is the app`);
        }
        // http → https, www. or localhost → 127.0.0.1: the app's own other address. Its links point there.
        origin = u.origin;
        own.add(origin);
      }
      const now = u.pathname + u.search;
      if (now === at) return;
      at = now;
      rec.redirectedTo = now === item.url ? undefined : now;
      if (answered >= 400) return; // every link that ends on an error page is a broken one
      if (item.from && !inBase(u)) leave(`redirects to ${u.pathname}, outside ${base}`);
      const target = withoutReturn(u, item.url);
      if (target !== item.url && visited.has(target)) leave(`redirects to ${target} (already visited)`);
      for (const p of [now, target]) add(visited, p, "visited");
    };
    /** What the page links to and says about itself. */
    const read = async () => {
      const seen = await inPage(page, look);
      links = await orFrozen(page.$$eval("[*|href]:is(a)", addresses).catch(() => []));
      for (const m of seen?.menus ?? []) add(menus, m, "menus");
      const path = at.replace(/\?.*$/, "");
      if (!item.from && (seen?.password || /(^|[/_-])((log|sign)[-_]?in|auth|sso)([/_-]|$)/i.test(path))) rec.signIn = true;
      if (n === 1) startText = seen?.text;
      // The "not found" page may name the address it was asked for.
      if (unknown && seen?.text === unknown.text.split(unknown.path).join(path)) {
        rec.notFound = true;
        note(`${rec.url}: answers ${rec.status}, but shows the same text as an address that doesn't exist: probably the app's "not found" page${item.from ? ` (linked from ${item.from})` : ""}`);
      }
    };
    const opts = { soft: true, fresh: true, screenshot: "screens", expect: "The page renders its content: no error page, blank screen or broken layout" };
    await step(
      `${n}. ${rec.url}`,
      async () => {
        try {
          let res;
          try {
            res = await page.goto(origin + item.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
          } catch (e) {
            const msg = String(e?.message ?? e).split("\n")[0];
            if (/Download is starting/i.test(msg)) leave("not HTML (download)");
            if (answered === 204 || answered === 205) leave(`no content (${answered})`);
            await inPage(page, () => 1); // Frozen when a script blocks the page from the start
            rec.status = 0;
            rec.error = msg.slice(0, 300);
            throw new Error(`${rec.url} did not load: ${rec.error}`);
          }
          landed();
          const type = res?.headers()["content-type"] ?? "";
          if (type && !/html/i.test(type) && !(answered >= 400)) leave(`not HTML (${type.split(";")[0].trim()})`);
          rec.unsettled = (await arrive((text) => note(`${rec.url}: ${text}`))) ?? undefined;
          landed(); // the page's own script may have gone elsewhere
          rec.status = answered;
          if (rec.status == null || rec.status < 400) await read();
        } catch (e) {
          if (!(e instanceof Frozen)) throw e;
          rec.status = answered;
          rec.error = e.message;
          await freshPage();
          Object.assign(opts, { screenshot: false, a11y: false }); // that one is blank
          throw new Error(`${rec.url}: ${rec.error}`);
        }
        const problems = [];
        if (rec.status >= 400) problems.push(`HTTP ${rec.status}${item.from ? ` (linked from ${item.from})` : ""}`);
        if (pageErrors.length) problems.push(`uncaught page error: ${pageErrors[0]}`);
        if (problems.length) throw new Error(`${rec.url}: ${problems.join("; ")}`);
      },
      opts,
    ).catch(async (e) => {
      if (e?.name === "QaSkip") return; // a skipped step, not a skipped crawl
      if (e?.name !== "QaStepFailed") throw e;
      // The step is soft, so this only means that the page froze while its evidence was taken.
      rec.error = FROZEN;
      await freshPage();
    });
    if (noPage) {
      skip(rec.url, item.from, noPage);
      send();
      continue;
    }
    if (pageErrors.length) rec.pageErrors = pageErrors.slice(0, 5);
    pages.push(rec);
    for (const href of links) consider(href, at, item.depth + 1);
    send(rec);
    await askFiles();
  }
  send(); // what was skipped after the last page

  if (!pages.length) {
    throw new CrawlFailed(`crawl: nothing was crawled: ${firstSkip ?? "no page to start from"}`);
  }
  const bad = pages.filter((p) => p.status >= 400 || p.status === 0 || p.error || p.pageErrors?.length);
  if (bad.length) {
    const parts = [];
    const broken = bad.filter((p) => p.status >= 400 || p.status === 0);
    const links = broken.filter((p) => p.from);
    if (links.length) parts.push(`${links.length} broken link${links.length > 1 ? "s" : ""} (${links.map((p) => `${p.url} ${p.status || "failed"}`).join(", ")})`);
    for (const p of broken.filter((p) => !p.from)) parts.push(`start page ${p.url} answered ${p.status || "nothing"}`);
    const frozen = bad.filter((p) => p.error && p.status !== 0);
    if (frozen.length) parts.push(`${frozen.map((p) => p.url).join(", ")} stopped responding`);
    const errs = bad.filter((p) => p.pageErrors?.length);
    if (errs.length) parts.push(`uncaught page errors on ${errs.map((p) => p.url).join(", ")}`);
    throw new CrawlFailed(`crawl: ${parts.join("; ")}`);
  }
});
