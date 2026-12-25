// `qagaze crawl`: boot the app like `run`, then run the built-in crawl flow
// (runtime/crawl.flow.mjs) under the same harness. Findings without hand-written flows: every
// reachable page gets a step with a screenshot, and broken links, error pages and uncaught page
// errors fail the gate. Writes a normal run dir (run.kind "crawl", flow id "crawl").
import path from "node:path";
import { joinUrl } from "./app.mjs";
import { parseDuration } from "./flows.mjs";
import { durationMs, endRun, readSetup, runFlows, startRun } from "./run.mjs";
import { scrubValue } from "./scrub.mjs";
import { c, CONFIG, parseArgs, PKG_ROOT, UsageError } from "./util.mjs";

export const CRAWL_SCRIPT = path.join(PKG_ROOT, "runtime", "crawl.flow.mjs");
export const CRAWL_DEFAULTS = CONFIG.crawl;
export const DEFAULT_EXCLUDE = CRAWL_DEFAULTS.exclude[0];

export const CRAWL_HELP = `qagaze crawl [options]

Visit every page reachable from the start page (same-origin <a href> links, breadth-first), one
step per page with its screenshots (a tall page has one per screen, at most 6) and the usual
evidence (console errors, failed requests, text).
No flow scripts needed. Signed out: it never logs in.

  --start <path>       where to start (default /; under the base URL's own path when it has one),
                       repeatable: \`--start / --start /settings\` also visits a page that no link
                       leads to
  --depth <n>          link depth from the start page (default 3)
  --max-pages <n>      stop after this many pages (default 50)
  --include <regex>    only follow links whose path matches, repeatable
  --exclude <regex>    don't follow links whose path matches, repeatable; replaces the default
                       ${DEFAULT_EXCLUDE} (keep logout in yours)
  --url <base>, --headed / --headless, --skip-start, --keep-app   as for \`qagaze run\`

Settings: flags, else qa.config.json "crawl": { "start" (a path or a list), "depth", "maxPages",
"include", "exclude" } (regex strings, matched case-insensitively against path + query), else the
defaults. Config only: "settleMs", how much longer a page gets that still looks unfinished once its
requests settle (nothing in its main area, a spinner, "Loading…"; default 5000, 0 = don't wait), and
"timeout" for the whole crawl (like "20m"; default 15 s a page, at least "flowTimeout").

Not visited but listed: other origins (external), pages outside the base URL's own path, excluded
paths, links past --depth or --max-pages, more than 5 query variants of one path. #fragments are the
same page. Files (a PDF, an image) aren't opened, only asked for (HEAD): one that isn't there is a
broken link.
Links that turn out to be no page to judge are skipped steps, listed too: downloads, JSON, redirects
to another site, out of the base URL's own path or to a page already visited (the sign-in page).

Gate: fails on a page that answers >= 400 or doesn't load (a broken link), on an uncaught page
error, on a page that stops responding, and when no page was crawled at all. Listed, not gated:
console errors, failed sub-requests, and pages that answer 200 but show the app's "not found" page.
Collapsed menus in the navigation are named, not opened: pages behind them need a --start.

The run dir is a normal one (flow id \`crawl\`): results.json has a \`crawl\` section (pages,
brokenLinks, files, external, skipped, menus); \`qagaze report\`, judgments.json, watch and stop work as for run.

Exit: 0 gate passed, 1 gate failed or stopped, 2 usage/config or another run is going in this repo,
3 app not reachable.`;

/** Crawl settings: flags > qa.config.json `crawl` > defaults. Throws UsageError on bad values. */
export function crawlSettings(args = {}, cfg = {}) {
  cfg = cfg ?? {};
  const int = (name, v, min) => {
    if (v === undefined || v === null || v === "") return undefined;
    const n = typeof v === "number" ? v : /^\d+$/.test(String(v).trim()) ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < min) throw new UsageError(`${name}: expected a whole number >= ${min}, got ${JSON.stringify(v)}`);
    return n;
  };
  const list = (name, v) => {
    if (v === undefined || v === null) return undefined;
    const arr = Array.isArray(v) ? v : [v];
    for (const re of arr) {
      if (typeof re !== "string" || !re) throw new UsageError(`${name}: expected regex strings`);
      try {
        new RegExp(re, "i");
      } catch (e) {
        throw new UsageError(`${name}: bad regex ${JSON.stringify(re)}: ${e.message}`);
      }
    }
    return arr;
  };
  const starts = [args.start ?? cfg.start ?? CRAWL_DEFAULTS.start].flat();
  if (!starts.length || starts.some((s) => typeof s !== "string" || !s)) throw new UsageError("crawl start: expected a path like /, or a list of paths");
  return {
    start: starts.length === 1 ? starts[0] : starts,
    depth: int("--depth", args.depth, 0) ?? int("crawl.depth", cfg.depth, 0) ?? CRAWL_DEFAULTS.depth,
    maxPages: int("--max-pages", args["max-pages"], 1) ?? int("crawl.maxPages", cfg.maxPages, 1) ?? CRAWL_DEFAULTS.maxPages,
    settleMs: int("crawl.settleMs", cfg.settleMs, 0) ?? CRAWL_DEFAULTS.settleMs,
    include: list("--include", args.include) ?? list("crawl.include", cfg.include) ?? CRAWL_DEFAULTS.include,
    exclude: list("--exclude", args.exclude) ?? list("crawl.exclude", cfg.exclude) ?? CRAWL_DEFAULTS.exclude,
  };
}

/** The time limit of a whole crawl: crawl.timeout, else 15 s a page, at least flowTimeout. */
export function crawlTimeout(config, maxPages) {
  const set = config.crawl?.timeout;
  if (set !== undefined && parseDuration(set) === null) throw new UsageError(`crawl.timeout: expected a duration like "20m", got ${JSON.stringify(set)}`);
  return set ?? `${Math.max(durationMs(config.flowTimeout), maxPages * 15_000) / 1000}s`;
}

export async function cmdCrawl(argv) {
  const args = parseArgs(argv, { start: "multi", depth: "string", "max-pages": "string", include: "multi", exclude: "multi", headed: "bool", headless: "bool", "skip-start": "bool", "keep-app": "bool", url: "string", help: "bool" }, { hint: () => "use --start <path>" });
  if (args.help) return console.log(CRAWL_HELP), 0;
  const setup = readSetup(args);
  const { config, envFile } = setup;
  const settings = crawlSettings(args, config.crawl);
  const starts = [settings.start].flat().map((s) => {
    try {
      const start = new URL(joinUrl(config.app.baseUrl, s)); // under a base URL's own path, like env.url()
      if (start.origin !== new URL(config.app.baseUrl).origin) throw new Error("other origin");
      return start.pathname + start.search + start.hash;
    } catch {
      throw new UsageError(`--start ${s}: must be a path on ${config.app.baseUrl}`);
    }
  });
  settings.start = starts.length === 1 ? starts[0] : starts;

  // A run of one built-in flow, with the same automatic checks and page budgets: every crawled page is a step.
  const flow = { id: "crawl", title: "Crawl", tags: ["crawl"], script: CRAWL_SCRIPT, spec: null, state: "built-in", after: [], timeout: crawlTimeout(config, settings.maxPages) };
  const t = await startRun("crawl", args, setup, {
    flows: [flow],
    extraEnv: {
      QA_CRAWL: JSON.stringify({ ...settings, ignoreRequests: config.ignoreRequests }),
      // A crawl judges whole pages, so it keeps more of their text than a flow's step does.
      QA_TEXT_LIMIT: envFile.QA_TEXT_LIMIT ?? process.env.QA_TEXT_LIMIT ?? "10000",
    },
    flags: { crawl: settings },
    // frozen: not applicable, the crawl script ships with qagaze.
    own: { scripts: {}, unbuilt: [], notBuilt: [], env: {}, reuse: false, frozen: null, changedDuringRun: [] },
  });
  console.log(c.dim(`crawl ${starts.join(", ")} · depth ${settings.depth} · max ${settings.maxPages} pages${settings.include.length ? ` · include ${settings.include.join(", ")}` : ""} · exclude ${settings.exclude.join(", ") || "nothing"}`));
  await runFlows(t);
  const [r] = t.results;
  r.script = "(built-in) crawl";
  return endRun(t, crawlFromEvents(r.events, scrubValue(settings, t.secrets)));
}

/**
 * The crawl section of results.json from the harness events. Each `crawl` event has a page and what was new on it, so a crawl
 * that was cut short (its time limit, `qagaze stop`) has its lists too, and the pages it knew of but didn't get to.
 */
export function crawlFromEvents(events, settings) {
  const found = events.filter((e) => e.type === "crawl");
  if (!found.length) return null;
  const all = (list) => found.flatMap((e) => e[list] ?? []);
  // The last word on each page: one that hangs after its step is sent again.
  const pages = [...new Map(all("page").map((p) => [p.step, { ...p, ...problemCounts(p, events) }])).values()];
  const skipped = all("skipped");
  const done = new Set([...all("visited"), ...skipped.map((s) => s.url)]);
  const left = all("queued").filter((q) => !done.has(q.url));
  const { origin } = found.at(-1);
  return {
    settings,
    pages,
    brokenLinks: pages.filter((p) => (p.status >= 400 || p.status === 0) && p.from).map(({ url, status, from }) => ({ url, status, from })),
    files: all("files"), // links to files that are there
    external: all("external"),
    skipped: [...skipped, ...left.map((q, i) => ({ ...q, reason: i ? "not reached: the crawl ended before it" : "not finished: the crawl ended here" }))],
    menus: all("menus"),
    ...(origin ? { origin } : {}),
    ...(left.length ? { partial: true } : {}),
  };
}

/** A crawled page's counts, from the evidence of its step. What the page itself says already isn't counted again: that it didn't answer, and its uncaught errors. */
function problemCounts(page, events) {
  const s = events.find((e) => e.type === "step" && e.index === page.step);
  if (!s?.totals) return {};
  const itself = s.failedRequests[0]?.status === page.status ? 1 : 0; // nothing is asked for before the page has answered
  return {
    consoleErrors: s.totals.consoleErrors - s.console.filter((m) => m.text.startsWith("[pageerror]")).length,
    failedRequests: s.totals.failedRequests - itself,
  };
}
