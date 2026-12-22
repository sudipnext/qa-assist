// `qagaze crawl`: boot the app like `run`, then run the built-in crawl flow
// (runtime/crawl.flow.mjs) under the same harness. Findings without hand-written flows: every
// reachable page gets a step with a screenshot, and broken links, error pages and uncaught page
// errors fail the gate. Writes a normal run dir (run.kind "crawl", flow id "crawl").
import { mkdirSync } from "node:fs";
import path from "node:path";
import { captureLogs, ensureApp, stopApp } from "./app.mjs";
import { buildRunOutputs } from "./collect.mjs";
import { clearRunFiles, flowLine, killTree, LiveLog } from "./live.mjs";
import { crawlLine, gateCounts, timingLine } from "./report.mjs";
import { currentHarnessPid, engineVersion, readLatest, relinkLatest, resolveBrowser, runFlow } from "./run.mjs";
import { scrubDir, scrubText } from "./scrub.mjs";
import { c, displayCheck, findQaDir, git, loadConfig, parseArgs, parseEnvFile, PKG, PKG_ROOT, resolveHeaded, secretValues, stamp, UsageError, withUrl } from "./util.mjs";

export const CRAWL_SCRIPT = path.join(PKG_ROOT, "runtime", "crawl.flow.mjs");
export const DEFAULT_EXCLUDE = "(logout|log-out|signout|sign-out|delete|remove)";
export const CRAWL_DEFAULTS = { start: "/", depth: 3, maxPages: 50, settleMs: 5000, include: [], exclude: [DEFAULT_EXCLUDE] };

export const CRAWL_HELP = `qagaze crawl [options]

Visit every page reachable from the start page (same-origin <a href> links, breadth-first), one
step per page with a screenshot and the usual evidence (console errors, failed requests, text).
No flow scripts needed. Signed out: it never logs in.

  --start <path>       where to start (default /)
  --depth <n>          link depth from the start page (default 3)
  --max-pages <n>      stop after this many pages (default 50)
  --include <regex>    only follow links whose path matches, repeatable
  --exclude <regex>    don't follow links whose path matches, repeatable; replaces the default
                       ${DEFAULT_EXCLUDE} (keep logout in yours)
  --url <base>, --headed / --headless, --skip-start, --keep-app   as for \`qagaze run\`

Settings: flags, else qa.config.json "crawl": { "start", "depth", "maxPages", "include",
"exclude" } (regex strings, matched case-insensitively against path + query), else the defaults.
A page that still looks unfinished once its requests settle (nothing in its main area, a spinner,
"Loading…") gets up to "settleMs" more (config only, default 5000; 0 = don't wait).

Not visited but listed: other origins (external), excluded paths, links past --depth or
--max-pages, more than 5 query variants of one path, non-HTML files. #fragments are the same page.

Gate: fails on a page that answers >= 400 or doesn't load (a broken link), and on an uncaught
page error. Console errors and failed sub-requests are recorded and listed, not gated.

The run dir is a normal one (flow id \`crawl\`): results.json has a \`crawl\` section (pages,
brokenLinks, external, skipped); \`qagaze report\`, judgments.json, watch and stop work as for run.

Exit: 0 gate passed, 1 gate failed or stopped, 2 usage/config, 3 app not reachable.`;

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
  const start = args.start ?? cfg.start ?? CRAWL_DEFAULTS.start;
  if (typeof start !== "string" || !start) throw new UsageError("crawl start: expected a path like /");
  return {
    start,
    depth: int("--depth", args.depth, 0) ?? int("crawl.depth", cfg.depth, 0) ?? CRAWL_DEFAULTS.depth,
    maxPages: int("--max-pages", args["max-pages"], 1) ?? int("crawl.maxPages", cfg.maxPages, 1) ?? CRAWL_DEFAULTS.maxPages,
    settleMs: int("crawl.settleMs", cfg.settleMs, 0) ?? CRAWL_DEFAULTS.settleMs,
    include: list("--include", args.include) ?? list("crawl.include", cfg.include) ?? CRAWL_DEFAULTS.include,
    exclude: list("--exclude", args.exclude) ?? list("crawl.exclude", cfg.exclude) ?? CRAWL_DEFAULTS.exclude,
  };
}

export async function cmdCrawl(argv) {
  const args = parseArgs(argv, { start: "string", depth: "string", "max-pages": "string", include: "multi", exclude: "multi", headed: "bool", headless: "bool", "skip-start": "bool", "keep-app": "bool", url: "string", help: "bool" });
  if (args.help) return console.log(CRAWL_HELP), 0;
  if (args.headed && args.headless) throw new UsageError("--headed and --headless: pick one");
  if (args._.length) throw new UsageError(`unexpected argument: ${args._[0]} (use --start <path>)`);
  const qaDir = findQaDir();
  const repoDir = path.dirname(qaDir);
  const config = withUrl(loadConfig(qaDir), args.url);
  const settings = crawlSettings(args, config.crawl);
  try {
    if (new URL(settings.start, config.app.baseUrl).origin !== new URL(config.app.baseUrl).origin) throw new Error("other origin");
  } catch {
    throw new UsageError(`--start ${settings.start}: must be a path on ${config.app.baseUrl}`);
  }

  const envFile = parseEnvFile(path.join(qaDir, ".env.qa"));
  const secrets = secretValues(envFile, config);
  const headed = resolveHeaded({ args, config, envFile });
  const display = headed ? displayCheck({ env: { ...process.env, ...envFile } }) : null;
  if (display && !display.ok) console.log(c.yellow(`warning: ${display.message}; ${display.fix}`));
  const browser = await resolveBrowser(config);
  const sha = git(["rev-parse", "--short", "HEAD"], repoDir);
  const runId = `${stamp()}-${sha ?? "nogit"}`;
  const reportsDir = path.join(qaDir, "reports");
  const runDir = path.join(reportsDir, "runs", runId);
  mkdirSync(path.join(runDir, "logs"), { recursive: true });
  const live = new LiveLog(runDir, { runId, secrets, total: 1 });
  const previousRun = readLatest(reportsDir);
  relinkLatest(reportsDir, runId);

  const startedAt = new Date();
  const run = {
    id: runId,
    kind: "crawl",
    startedAt: startedAt.toISOString(),
    repo: path.basename(repoDir),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir),
    sha: git(["rev-parse", "HEAD"], repoDir),
    dirty: git(["status", "--porcelain"], repoDir) ? true : sha ? false : null,
    baseUrl: config.app.baseUrl,
    tool: PKG.version,
    engine: engineVersion(),
    browser: browser.path ?? "playwright chromium",
    previousRun,
    restarts: [],
    flags: { headed, crawl: settings },
    // The same automatic checks and page budgets as `run`: every crawled page is a step.
    checks: config.checks,
    budgets: config.budgets,
    scripts: {},
    unbuilt: [],
    notBuilt: [],
    env: {},
    reuse: false,
  };
  console.log(`run dir: ${runDir}`);
  console.log(c.dim(`crawl ${settings.start} · depth ${settings.depth} · max ${settings.maxPages} pages${settings.include.length ? ` · include ${settings.include.join(", ")}` : ""} · exclude ${settings.exclude.join(", ") || "nothing"}`));
  const onSignal = (sig) => {
    const pid = currentHarnessPid();
    if (pid) killTree(pid, "SIGTERM");
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const flow = { id: "crawl", title: "Crawl", tags: ["crawl"], script: CRAWL_SCRIPT, spec: null, state: "built-in", specSteps: [], timeout: config.crawl?.timeout };
  let app;
  let appStartMs = null;
  let exitCode = 0;
  const results = [];
  try {
    const appStarted = Date.now();
    app = await ensureApp(config, qaDir, runDir, { skipStart: args["skip-start"] });
    appStartMs = Date.now() - appStarted;
    live.flowBegin(flow, 1);
    console.log(`${c.dim("▶")} crawl`);
    const extraEnv = { QA_CRAWL: JSON.stringify({ ...settings, ignoreRequests: config.ignoreRequests }) };
    const r = await runFlow(flow, { qaDir, runDir, config, envFile, extraEnv, secrets, browserPath: browser.path, headed, display, failFast: false, live });
    r.script = "(built-in) crawl";
    results.push(r);
    live.flowResult(r);
    console.log(scrubText(flowLine({ flow: r.id, status: r.status, ms: r.ms, error: r.error }), secrets).text);
  } catch (e) {
    if (e.code === 3) {
      console.error(c.red(e.message));
      exitCode = 3;
    } else throw e;
  } finally {
    captureLogs(config, qaDir, runDir);
    if (!args["keep-app"]) stopApp(config, qaDir, app);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  run.finishedAt = new Date().toISOString();
  run.durationMs = Date.now() - startedAt.getTime();
  run.timing = { totalMs: run.durationMs, appStartMs, restartsMs: 0, flows: results.map((r) => ({ id: r.id, status: r.status, ms: r.ms })) };
  run.frozen = null; // not applicable: no repo scripts, the crawl script ships with qagaze
  run.changedDuringRun = [];
  const crawl = crawlFromEvents(results[0]?.events ?? [], settings);
  const out = buildRunOutputs({ runDir, run, flows: results, notRun: [], appFailed: exitCode === 3, ignoreRequests: config.ignoreRequests, crawl });
  live.runEnd(out.gate);
  clearRunFiles(runDir);
  const scrub = scrubDir(runDir, secrets);
  if (scrub.redactions) console.log(c.yellow(`scrub: redacted ${scrub.redactions} secret occurrence(s) in ${scrub.files} file(s)`));

  console.log(`\n${out.gate.status === "passed" ? c.green("GATE PASSED") : c.red(`GATE ${out.gate.status.toUpperCase()}`)}  ${gateCounts(out.gate)}`);
  if (crawl) console.log(`crawl:   ${crawlLine(crawl)}`);
  console.log(`time:    ${timingLine(run.timing)}`);
  console.log(`report:  ${path.join(runDir, "report.html")}`);
  console.log(`review:  ${path.join(runDir, "review.md")}  (agent: judge every page, then write judgments.json and run \`qagaze report\`)`);
  if (exitCode) return exitCode;
  return out.gate.status === "passed" ? 0 : 1;
}

/** The crawl section of results.json from the harness events: the final `crawl` event, else the pages seen so far. */
export function crawlFromEvents(events, settings) {
  const end = events.find((e) => e.type === "crawl");
  if (end) return { settings: end.settings ?? settings, pages: end.pages ?? [], brokenLinks: end.brokenLinks ?? [], external: end.external ?? [], skipped: end.skipped ?? [] };
  const pages = events.filter((e) => e.type === "crawl-page").map((e) => e.page);
  if (!pages.length) return null;
  const brokenLinks = pages.filter((p) => (p.status >= 400 || p.status === 0) && p.from).map((p) => ({ url: p.url, status: p.status, from: p.from }));
  return { settings, pages, brokenLinks, external: [], skipped: [], partial: true };
}
