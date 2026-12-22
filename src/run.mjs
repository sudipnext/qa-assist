// `qagaze run`: boot the app, run every selected flow script under the Playwright harness
// (src/harness.mjs, one process per flow), collect evidence into a run dir.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, lstatSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { captureLogs, ensureApp, restartApp, restartPlan, stopApp } from "./app.mjs";
import { MODE_TEXT, modeBlocker, modeProblem, modeWarning } from "./modes.mjs";
import { afterBlocker, LEGACY_K6_REASON, legacyK6Hint, listFlows, orderFlows, parseDuration, selectFlows } from "./flows.mjs";
import { buildRunOutputs } from "./collect.mjs";
import { resolveBudgets } from "./budgets.mjs";
import { gateCounts, notBuiltLine, NOTHING_RAN, nothingRan, reuseSwitches, timingLine } from "./report.mjs";
import { clearFlowPid, clearRunFiles, flowLine, killTree, LiveLog, qaEventFromLogLine, stopAllRequested, takeStop, writeFlowPid } from "./live.mjs";
import { scrubDir, scrubText, scrubZip } from "./scrub.mjs";
import { c, displayCheck, findBrowser, findQaDir, git, loadConfig, parseArgs, parseEnvFile, PKG, PKG_ROOT, resolveHeaded, secretValues, sha12, stamp, UsageError, withUrl } from "./util.mjs";

const HARNESS = path.join(PKG_ROOT, "src", "harness.mjs");
const require_ = createRequire(import.meta.url);

export const RUN_HELP = `qagaze run [options]

  --only <ids>        comma-separated flow ids
  --tag <tags>        only flows with one of these tags
  --headed            show the browser for this run
  --headless          hide the browser for this run
                      (default: QA_HEADED in the env or .env.qa, else qa.config.json browser.headed)
  --mode <mode>       read-only, standard or full for this run (default: qa.config.json mode,
                      else standard); flows whose \`data:\` the mode doesn't allow are skipped
  --url <base>        test the app running at this URL instead of app.baseUrl (the user's own
                      machine, a preview, staging); QAGaze starts, stops and restarts nothing
  --skip-start        don't start the app; fail if it isn't up
  --keep-app          leave the app running if QAGaze started it
  --fail-fast         end each flow at its first failed step (soft steps too)
  --strict            unbuilt flows fail the gate instead of being skipped (for CI)
  --env KEY=VALUE     an extra env var for the flow scripts, repeatable (ids, not secrets: keys with
                      KEY, TOKEN, SECRET or PASSWORD in the name are refused; secrets go in .env.qa).
                      QA_REUSE_<THING>=<id> is a build-only reuse switch: needs --only <one id>,
                      and the run is a \`build run (reused state)\`, never frozen

Building scripts and running QA are separate. A QA run (no --only, or several --only ids) runs
the built scripts (\`ok\` in \`qagaze flows\`) and skips the rest: missing-script, unstamped,
drift and no-spec as \`not built\`, stale as \`spec changed, rebuild\`, legacy-k6 (a scripts/<id>.k6.js
from QAGaze < 0.6) as \`k6 script, rebuild for Playwright\`. It never refuses and exits
non-zero only on real failures (with --strict, unbuilt flows fail the gate too). \`--only <one id>\`
runs that flow whatever its state (a legacy-k6 one exits 2: rewrite it first), for building and fixing a script. results.json records the
script hashes used and \`frozen: true\` when every flow that ran was built and no script or flow
file changed during the run.

Building a costly flow: once a run has made the costly item (a generated deck, an upload), iterate
the later steps against it with \`--only <id> --env QA_REUSE_<THING>=<id>\`; the script skips the
steps that create it. The final recorded run and every QA run go without a reuse switch.

Flows run in \`after\` order (ties by id). A flow whose \`after\` flow didn't pass is skipped;
\`--only\` runs just the named flows, so name the earlier ones too to run a whole chain.

While it runs: one line per finished step, <run>/live.md and <run>/live.jsonl stay current;
\`qagaze watch latest --follow\` follows it, \`qagaze stop latest\` stops the running flow.

Exit: 0 all scripted checks passed (skipped unbuilt flows don't count), 1 a check failed, a flow
was stopped, or (--strict) a flow isn't built, 2 usage/config, 3 app not reachable.`;

export async function cmdRun(argv) {
  const args = parseArgs(argv, { only: "list", tag: "list", headed: "bool", headless: "bool", "skip-start": "bool", "keep-app": "bool", "fail-fast": "bool", strict: "bool", env: "multi", url: "string", mode: "string", help: "bool" });
  if (args.help) return console.log(RUN_HELP), 0;
  if (args.headed && args.headless) throw new UsageError("--headed and --headless: pick one");
  const extraEnv = parseExtraEnv(args.env ?? [], { only: args.only });
  const qaDir = findQaDir();
  const repoDir = path.dirname(qaDir);
  const config = withUrl(loadConfig(qaDir), args.url);
  if (args.mode !== undefined && modeProblem(args.mode)) throw new UsageError(`--mode: ${modeProblem(args.mode)}`);
  const mode = args.mode ?? config.mode;

  const allFlows = orderFlows(listFlows(qaDir));
  const selected = selectFlows(allFlows, { only: args.only, tag: args.tag });
  const wanted = allFlows.filter((f) => (!args.only?.length || args.only.includes(f.id)) && (!args.tag?.length || f.tags.some((t) => args.tag.includes(t))));
  // A QA run runs the built (`ok`) scripts and skips the rest; it never builds and never refuses.
  // `--only <one id>` is build iteration (section C of the playbook), so it runs the script whatever its state.
  const fullRun = !isBuildRun(args.only);
  // A k6 script from QAGaze < 0.6 can't run under Playwright, not even while building.
  const legacy = fullRun ? null : allFlows.find((f) => f.id === args.only[0] && f.state === "legacy-k6");
  if (legacy) throw new UsageError(`${legacy.id}: ${LEGACY_K6_REASON}: ${legacyK6Hint(legacy.id)}`);
  const unbuilt = wanted.filter((f) => f.state !== "ok");
  const skipUnbuilt = fullRun && unbuilt.length > 0;
  const flows = skipUnbuilt ? wanted : selected;
  const notRun = skipUnbuilt ? [] : wanted.filter((f) => !flows.includes(f)).map((f) => ({ id: f.id, title: f.title, reason: f.state }));
  if (!flows.length) {
    const missing = notRun.filter((f) => f.reason === "missing-script").map((f) => f.id);
    throw new UsageError(missing.length ? `no scripts to run; flows without a script: ${missing.join(", ")} (write qagaze/scripts/<id>.flow.mjs)` : "no flows selected");
  }

  // With --url QAGaze doesn't run the app, so it can't restart it: those flows are skipped, not a config error.
  for (const f of flows) if (f.restart === "before" && !config.urlOverride) restartPlan(config, f.id); // config error: exit 2 before anything runs
  const envFile = parseEnvFile(path.join(qaDir, ".env.qa"));
  const secrets = secretValues(envFile, config);
  const headed = resolveHeaded({ args, config, envFile });
  const display = headed ? displayCheck({ env: { ...process.env, ...envFile } }) : null;
  if (display && !display.ok) console.log(c.yellow(`warning: ${display.message}; ${display.fix}`));
  const browser = await resolveBrowser(config); // usage error (exit 2) before any run dir exists
  const sha = git(["rev-parse", "--short", "HEAD"], repoDir);
  const runId = `${stamp()}-${sha ?? "nogit"}`;
  const reportsDir = path.join(qaDir, "reports");
  const runDir = path.join(reportsDir, "runs", runId);
  mkdirSync(path.join(runDir, "logs"), { recursive: true });
  // live.jsonl exists before `latest` points here, so `qagaze watch latest` never sees a half-made run.
  const live = new LiveLog(runDir, { runId, secrets, total: flows.length });
  const previousRun = readLatest(reportsDir);
  relinkLatest(reportsDir, runId);

  const startedAt = new Date();
  const run = {
    id: runId,
    kind: "run",
    startedAt: startedAt.toISOString(),
    repo: path.basename(repoDir),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir),
    sha: git(["rev-parse", "HEAD"], repoDir),
    dirty: git(["status", "--porcelain"], repoDir) ? true : sha ? false : null,
    baseUrl: config.app.baseUrl,
    // The QA mode (modes.mjs): what this run was allowed to change. skippedByMode: the flows it left out.
    mode,
    tool: PKG.version,
    engine: engineVersion(),
    browser: browser.path ?? "playwright chromium",
    previousRun,
    restarts: [],
    flags: { only: args.only ?? null, tag: args.tag ?? null, headed, failFast: !!args["fail-fast"], strict: !!args.strict },
    // Automatic checks after every step (qa.config.json `checks`) and how they count toward the gate.
    checks: config.checks,
    // Page budgets from qa.config.json (a flow's front matter can override them; see flow.budgets).
    budgets: config.budgets,
    trace: config.browser.trace === "off" ? "off" : "on-failure",
    // The scripts and flow specs this run used (sha256, 12 hex), checked again when it ends.
    scripts: hashFlows(wanted, qaDir),
    // Selected flows that weren't built; `skipped: false` only for a single `--only` flow run while building.
    unbuilt: unbuilt.map((f) => ({ id: f.id, state: f.state, skipped: skipUnbuilt })),
    // The ids a QA run skipped because their script isn't built (the report's "Not built" line).
    notBuilt: skipUnbuilt ? unbuilt.map((f) => f.id) : [],
    // --env KEY=VALUE pairs passed to the scripts (ids, never secrets), and whether one is a QA_REUSE_* build switch.
    env: extraEnv,
    reuse: Object.keys(extraEnv).some(isReuseKey),
  };
  console.log(`run dir: ${runDir}`);
  if (run.reuse) console.log(c.yellow(`build run (reused state): ${reuseSwitches(run)}; not a QA result`));
  const onSignal = (sig) => {
    // The harness runs in its own process group (so `qagaze stop` can end it with its browser); take it down with us.
    if (currentFlow) killTree(currentFlow, "SIGTERM");
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const unbuiltReasons = new Map(skipUnbuilt ? unbuilt.map((f) => [f.id, unbuiltReason(f)]) : []);
  for (const f of unbuilt.filter((f) => unbuiltReasons.has(f.id))) console.log(c.yellow(`${args.strict ? "error" : "skip"}: ${f.id}: ${unbuiltReasons.get(f.id)} (${f.state})${args.strict ? "; fails the gate (--strict)" : ""}`));
  // Built flows this run leaves out: switched off by a person (`--only <one id>`, building, still runs it),
  // not allowed by the mode, or needing an app restart QAGaze can't do with --url.
  const leftOut = new Map();
  run.skippedByMode = [];
  run.disabled = [];
  for (const f of flows.filter((f) => !unbuiltReasons.has(f.id))) {
    if (fullRun && config.disabled[f.id] !== undefined) {
      leftOut.set(f.id, `disabled: ${config.disabled[f.id] || "switched off"} (qagaze flows --enable ${f.id})`);
      run.disabled.push(f.id);
    } else if (modeBlocker(mode, f)) {
      leftOut.set(f.id, modeBlocker(mode, f));
      run.skippedByMode.push(f.id);
    } else if (f.restart === "before" && config.urlOverride) leftOut.set(f.id, "restart: before, but --url points at an app QAGaze doesn't run");
  }
  console.log(c.dim(`mode ${mode}: ${MODE_TEXT[mode]}`));
  const risky = modeWarning(mode, config.app.baseUrl);
  if (risky) console.log(c.yellow(`warning: ${risky}`));
  for (const [id, why] of leftOut) console.log(c.yellow(`skip: ${id}: ${why}`));
  for (const f of flows.filter((f) => !unbuiltReasons.has(f.id))) if (f.state === "stale" || f.state === "unstamped")
    console.log(c.yellow(`warning: ${f.id}: script is ${f.state} (flow spec changed or never stamped); regenerate it and run \`qagaze stamp ${f.id}\``));
  for (const f of flows.filter((f) => !unbuiltReasons.has(f.id))) if (f.state === "drift")
    console.log(c.yellow(`warning: ${f.id}: script drift (its steps don't match flows/${path.basename(f.spec)}: ${f.drift[0]}); fix it and run \`qagaze stamp ${f.id}\``));

  let app;
  let appStartMs = null;
  let exitCode = 0;
  const results = [];
  try {
    const appStarted = Date.now();
    app = await ensureApp(config, qaDir, runDir, { skipStart: args["skip-start"] });
    appStartMs = Date.now() - appStarted;
    const outcomes = new Map(notRun.map((n) => [n.id, `not run: ${n.reason}`]));
    for (const [i, f] of flows.entries()) {
      live.flowBegin(f, i + 1);
      const blocked = stopAllRequested(runDir) ? "run stopped (qagaze stop --all)" : unbuiltReasons.get(f.id) ?? leftOut.get(f.id) ?? afterBlocker(f, outcomes);
      if (!blocked && f.restart === "before") {
        const r = await restartApp(config, qaDir, runDir, app, { flowId: f.id, log: (m) => console.log(c.dim(m)) });
        app = r.handle;
        const line = `restarted app before ${f.id} (${Math.round(r.ms / 1000)}s)`;
        run.restarts.push({ before: f.id, how: r.how, ms: r.ms, line });
        console.log(c.dim(`${line} with ${r.how}`));
      }
      console.log(`${c.dim("▶")} ${f.id}`);
      const r = blocked ? skippedResult(f, blocked, qaDir) : await runFlow(f, { qaDir, runDir, config, envFile, extraEnv, secrets, browserPath: browser.path, headed, display, failFast: !!args["fail-fast"], live });
      results.push(r);
      outcomes.set(f.id, r.status);
      live.flowResult(r);
      console.log(scrubText(flowLine({ flow: f.id, status: r.status, ms: r.ms, error: r.error }), secrets).text);
    }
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
  run.timing = { totalMs: run.durationMs, appStartMs, restartsMs: run.restarts.reduce((n, x) => n + x.ms, 0), flows: results.map((r) => ({ id: r.id, status: r.status, ms: r.ms })) };
  // Frozen: every flow that ran was built and no script or spec changed while the run went on, so the
  // results come from the saved scripts and nothing was fixed mid-run. Skipped unbuilt flows don't count.
  run.changedDuringRun = changedFiles(run.scripts, hashFlows(wanted, qaDir));
  run.frozen = !run.reuse && !run.unbuilt.some((u) => !u.skipped) && run.changedDuringRun.length === 0;
  const out = buildRunOutputs({ runDir, run, flows: results, notRun, appFailed: exitCode === 3, strict: !!args.strict, ignoreRequests: config.ignoreRequests });
  live.runEnd(out.gate);
  clearRunFiles(runDir);
  const scrub = scrubDir(runDir, secrets);
  if (scrub.redactions) console.log(c.yellow(`scrub: redacted ${scrub.redactions} secret occurrence(s) in ${scrub.files} file(s)`));

  console.log(`\n${out.gate.status === "passed" ? c.green("GATE PASSED") : c.red(`GATE ${out.gate.status.toUpperCase()}`)}  ${gateCounts(out.gate)}${notRun.length ? `, ${notRun.length} not run` : ""}`);
  if (nothingRan(out)) console.log(c.yellow(`warning: ${NOTHING_RAN}, so this run says nothing about the app (\`qagaze plan\` lists why)`));
  console.log(`time:    ${timingLine(run.timing)}`);
  if (run.reuse) console.log(c.yellow(`build run (reused state): ${reuseSwitches(run)}; the final recorded run goes without it`));
  if (run.changedDuringRun.length) console.log(c.yellow(`warning: scripts changed during the run: ${run.changedDuringRun.join(", ")} (not a frozen run; run again for a result from the saved scripts)`));
  console.log(`report:  ${path.join(runDir, "report.html")}`);
  console.log(`review:  ${path.join(runDir, "review.md")}  (agent: judge every step, then write judgments.json and run \`qagaze report\`)`);
  const nb = notBuiltLine(run);
  if (nb) console.log(`\n${nb}`);
  if (exitCode) return exitCode;
  return out.gate.status === "passed" ? 0 : 1;
}

/** The harness env for qa.config.json `checks` and `browser.trace` (QA_A11Y, QA_A11Y_IMPACT, QA_TRACE). */
export function checksEnv(config) {
  return {
    QA_A11Y: config.checks.a11y,
    QA_A11Y_IMPACT: config.checks.a11yImpact,
    QA_TRACE: config.browser.trace === "off" ? "off" : "on-failure",
  };
}

let currentFlow = null; // pid of the harness running now, for the signal handler
/** The pid of the harness running now (null between flows), for a command's signal handler. */
export const currentHarnessPid = () => currentFlow;

const SECRET_KEY = /KEY|TOKEN|SECRET|PASSWORD/i;
// Set by the runner itself (QA_RUN_DIR, QA_FLOW_ID, QA_BROWSER_PATH, …): not overridable with --env.
const RESERVED_KEY = /^QA_(?!REUSE_)/;
export const isReuseKey = (k) => k.startsWith("QA_REUSE_");
/** Build iteration: exactly one flow named with --only. Anything else is a QA run. */
export const isBuildRun = (only) => only?.length === 1;

/** `--env KEY=VALUE` values → { KEY: VALUE }. Refuses secret-looking and reserved keys, and a reuse switch in a QA run. */
export function parseExtraEnv(pairs, { only } = {}) {
  const out = {};
  for (const p of pairs) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(p);
    if (!m) throw new UsageError(`--env ${p}: expected KEY=VALUE`);
    const [, k, v] = m;
    if (SECRET_KEY.test(k)) throw new UsageError(`--env ${k}: looks like a secret (KEY, TOKEN, SECRET or PASSWORD in the name); it would be recorded in results.json. Put secrets in qagaze/.env.qa`);
    if (RESERVED_KEY.test(k)) throw new UsageError(`--env ${k}: set by QAGaze itself; use the run flags instead`);
    out[k] = v;
  }
  const reuse = Object.keys(out).filter(isReuseKey);
  if (reuse.length && !isBuildRun(only))
    throw new UsageError(`--env ${reuse.join(", ")}: a reuse switch is for building one flow (--only <id>); a QA run, and the final recorded run, make their own state`);
  return out;
}

export async function runFlow(flow, { qaDir, runDir, config, envFile, extraEnv = {}, secrets = [], browserPath, headed, display, failFast, live }) {
  const env = {
    ...process.env,
    ...envFile,
    ...extraEnv,
    QA_RUN_DIR: runDir,
    QA_FLOW_ID: flow.id,
    QA_BASE_URL: config.app.baseUrl,
    QA_FLOW_TIMEOUT: String(flow.timeout ?? config.flowTimeout),
    QA_VIEWPORT_WIDTH: String(config.browser.viewport?.width ?? 1366),
    QA_VIEWPORT_HEIGHT: String(config.browser.viewport?.height ?? 900),
    QA_HEADED: headed ? "1" : "",
  };
  delete env.QA_BROWSER_PATH;
  if (browserPath) env.QA_BROWSER_PATH = browserPath;
  if (failFast) env.QA_FAIL_FAST = "1";
  else delete env.QA_FAIL_FAST;
  if (headed && display) Object.assign(env, display.env); // e.g. an auto-detected Xwayland XAUTHORITY
  if (config.maskSelectors.length) env.QA_MASK_SELECTORS = config.maskSelectors.join("||");
  Object.assign(env, checksEnv(config));

  const timeoutMs = durationMs(flow.timeout ?? config.flowTimeout) + 120_000;
  const started = Date.now();
  // The harness prints QA_EVENT lines on stdout as they happen; everything else (its own output,
  // the script's console.log, Playwright's warnings) goes to logs/<flow>.log.
  const events = [];
  const noise = [];
  const onLine = (line, stream) => {
    const ev = stream === "stdout" ? qaEventFromLogLine(line) : null;
    if (ev) {
      events.push(ev);
      live.event(ev);
    } else if (line.trim()) noise.push(stream === "stderr" ? `[stderr] ${line}` : line);
  };
  const { code, signal, timedOut } = await new Promise((resolve) => {
    // Own process group: `qagaze stop` and timeouts end the harness together with its browser.
    const child = spawn(process.execPath, [HARNESS, flow.script], { cwd: path.dirname(flow.script), env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    currentFlow = child.pid;
    if (child.pid) writeFlowPid(runDir, child.pid, flow.id);
    const out = lineSplitter((l) => onLine(l, "stdout"));
    const err = lineSplitter((l) => onLine(l, "stderr"));
    child.stdout.on("data", out.push);
    child.stderr.on("data", err.push);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, "SIGTERM");
      setTimeout(() => killTree(child.pid, "SIGKILL"), 10_000).unref();
    }, timeoutMs);
    let finished = false;
    const done = (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      out.flush();
      err.flush();
      currentFlow = null;
      clearFlowPid(runDir);
      resolve({ code, signal, timedOut });
    };
    child.on("error", (e) => {
      noise.push(`[runner] ${e.message}`);
      done(null, null);
    });
    child.on("close", done);
  });
  const ms = Date.now() - started;
  const stopped = takeStop(runDir, flow.id);
  const end = events.find((e) => e.type === "flow-end");
  const traceZip = keepTrace(runDir, end?.trace, secrets, noise);

  // Logs for humans: the harness's own output, and the events as JSON lines.
  mkdirSync(path.join(runDir, "logs"), { recursive: true });
  writeFileSync(path.join(runDir, "logs", `${flow.id}.events.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(path.join(runDir, "logs", `${flow.id}.log`), noise.join("\n") + `\n--- harness exited ${code ?? signal ?? "?"} after ${ms} ms ---\n`);

  // Artifacts: the runtime saved them itself (artifact() and download()); the events say where.
  const artifacts = events
    .filter((e) => e.type === "artifact")
    .map((e) => ({ name: e.name, step: e.index, url: e.url, path: e.path, bytes: e.bytes, status: e.status, contentType: e.contentType, error: e.error }))
    .map((a) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)));

  const stderrLines = noise.filter((l) => l.startsWith("[stderr] ")).map((l) => l.slice(9));
  let status;
  let error;
  if (stopped) {
    status = "stopped";
    error = `stopped by qagaze stop${end ? "" : ` after ${events.filter((e) => e.type === "step").length} step(s)`}`;
  } else if (timedOut) {
    status = "error";
    error = `flow timed out after ${Math.round(timeoutMs / 1000)}s (the runner ended it)`;
  } else if (!end) {
    status = "error";
    error = firstMeaningful(stderrLines.join("\n")) || `the harness exited ${code ?? signal} without running the flow (script error?)`;
  } else {
    status = end.status;
    error = end.error;
  }
  return {
    id: flow.id,
    title: events.find((e) => e.type === "flow-start")?.title ?? flow.title,
    tags: flow.tags,
    spec: flow.spec ? path.relative(qaDir, flow.spec) : null,
    script: path.relative(qaDir, flow.script),
    scriptState: flow.state,
    specSteps: flow.specSteps ?? [],
    status,
    error,
    ms,
    events,
    artifacts,
    traceZip,
    // qa.config.json budgets with the flow's front matter `budgets:` on top.
    budgets: resolveBudgets(config.budgets, flow.budgets),
    harness: { exitCode: code, signal: signal ?? null, log: `logs/${flow.id}.log` },
  };
}

/**
 * The trace a failed flow kept, with .env.qa secrets redacted inside the zip (a trace records typed
 * values and request bodies). A trace that can't be scrubbed is deleted rather than kept with a secret.
 */
function keepTrace(runDir, rel, secrets, noise) {
  if (!rel) return undefined;
  const file = path.join(runDir, rel);
  if (!existsSync(file)) return undefined;
  try {
    scrubZip(file, secrets);
    return rel;
  } catch (e) {
    rmSync(file, { force: true });
    noise.push(`[runner] trace ${rel} deleted: couldn't scrub it (${e.message})`);
    return undefined;
  }
}

/** Calls `onLine` for each complete line of a stream; `flush()` hands over the last partial line. */
function lineSplitter(onLine) {
  let partial = "";
  return {
    push(chunk) {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop();
      for (const l of lines) onLine(l.replace(/\r$/, ""));
    },
    flush() {
      if (partial) onLine(partial);
      partial = "";
    },
  };
}

function skippedResult(flow, reason, qaDir) {
  return {
    id: flow.id,
    title: flow.title,
    tags: flow.tags,
    spec: flow.spec ? path.relative(qaDir, flow.spec) : null,
    script: flow.script ? path.relative(qaDir, flow.script) : null,
    scriptState: flow.state,
    specSteps: flow.specSteps ?? [],
    status: "skipped",
    error: reason,
    ms: 0,
    events: [],
    artifacts: [],
    harness: null,
  };
}

/** The skip reason for a flow a QA run doesn't run because its script isn't built. */
export function unbuiltReason(flow) {
  if (flow.state === "legacy-k6") return LEGACY_K6_REASON;
  return flow.state === "stale" ? "spec changed, rebuild" : "not built";
}

/** { id: { script, spec } } content hashes (null when the file is missing), paths relative to qaDir. */
export function hashFlows(flows, qaDir) {
  const h = (file) => (file && existsSync(file) ? { file: path.relative(qaDir, file), hash: sha12(readFileSync(file)) } : null);
  return Object.fromEntries(flows.map((f) => [f.id, { script: h(f.script), spec: h(f.spec) }]));
}

/** Files whose hash differs between two hashFlows() results. */
export function changedFiles(before, after) {
  const out = [];
  for (const [id, b] of Object.entries(before)) {
    const a = after[id] ?? {};
    for (const k of ["spec", "script"]) if ((b[k]?.hash ?? null) !== (a[k]?.hash ?? null)) out.push(b[k]?.file ?? a[k]?.file ?? `${id} ${k}`);
  }
  return out;
}

function firstMeaningful(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /error|exception|cannot|failed/i.test(l));
}

export function durationMs(d) {
  return parseDuration(d) ?? 10 * 60_000;
}

/** The browser for the harness: browser.executablePath, else Playwright's bundled Chromium, else a system Chrome. */
export async function resolveBrowser(config) {
  if (config.browser.executablePath) {
    if (!existsSync(config.browser.executablePath)) throw new UsageError(`browser.executablePath in qa.config.json doesn't exist: ${config.browser.executablePath}`);
    return { path: config.browser.executablePath, from: "browser.executablePath" };
  }
  const bundled = await playwrightChromium();
  // null path: the harness lets Playwright pick its own build (the headless shell when headless).
  if (bundled) return { path: null, from: "playwright" };
  const system = findBrowser({});
  if (system) return { path: system, from: "system" };
  throw new UsageError("no Chromium found: run `npx playwright install chromium`, or set browser.executablePath in qa.config.json");
}

/** The path of Playwright's bundled Chromium when it's installed, else null. */
export async function playwrightChromium() {
  try {
    const { chromium } = await import("playwright-core");
    const p = chromium.executablePath();
    return p && existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** The version of playwright-core this package resolves (what the harness runs with), or null if it doesn't resolve. */
export function playwrightVersion() {
  try {
    return JSON.parse(readFileSync(path.join(path.dirname(require_.resolve("playwright-core")), "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/** "playwright 1.66.1" (the version the harness runs with). */
export function engineVersion() {
  const v = playwrightVersion();
  return v ? `playwright ${v}` : "playwright";
}

export function readLatest(reportsDir) {
  const link = path.join(reportsDir, "latest");
  try {
    return path.basename(readlinkSync(link));
  } catch {
    return null;
  }
}

export function relinkLatest(reportsDir, runId) {
  const link = path.join(reportsDir, "latest");
  try {
    if (lstatSync(link)) unlinkSync(link);
  } catch {}
  try {
    symlinkSync(path.join("runs", runId), link);
  } catch {
    writeFileSync(link + ".txt", runId); // filesystems without symlinks
  }
}
