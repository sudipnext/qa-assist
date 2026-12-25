// `qagaze run`: boot the app, run every selected flow script under the Playwright harness
// (src/harness.mjs, one process per flow), collect evidence into a run dir.
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkAppCwd, endApp, ensureApp, failureText, keptLine, restartApp, restartPlan, stopApp } from "./app.mjs";
import { MODE_TEXT, modeProblem, modeWarning } from "./modes.mjs";
import { afterBlocker, leftOutFlows, listFlows, orderFlows, parseDuration, selectFlows } from "./flows.mjs";
import { buildRunOutputs, findPreviousRun } from "./collect.mjs";
import { resolveBudgets } from "./budgets.mjs";
import { crawlLine, crawlNotes, gateCounts, gateTitle, notBuiltLine, NOTHING_RAN, nothingRan, reusedLine, reuseSwitches, timingLine } from "./report.mjs";
import { clearFlowPid, clearRunFiles, endGroup, flowLine, groupAlive, killTree, LIVE_JSONL, LiveLog, pidAlive, qaEventFromLogLine, RUNNER_PID, runState, startOf, stopAllRequested, takeStop, writeFlowPid } from "./live.mjs";
import { scrubDir, scrubText, scrubValue, scrubZip } from "./scrub.mjs";
import { c, displayCheck, errorText, findBrowser, findQaDir, git, loadConfig, parseArgs, parseEnvFile, PKG, PKG_ROOT, readJson, resolveHeaded, resolveRunDir, secretValues, sha12, shq, newRunDir, UsageError, versionProblem, withUrl, writeFileSafe } from "./util.mjs";

const HARNESS = path.join(PKG_ROOT, "src", "harness.mjs");
const RUNNER_GRACE_MS = 120_000; // after a flow's own limit: the harness gets this long to end it
const LOG_CAP = 20 * 1024 * 1024; // of logs/<flow>.log
const MAX_LINE = 256 * 1024; // of the script's own output (dots without a newline); events are never cut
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
  --keep-app          leave the app running if QAGaze started it (else it's stopped however the run ends)
  --fail-fast         end each flow at its first failed step (soft steps too)
  --strict            unbuilt flows fail the gate instead of being skipped (for CI)
  --env KEY=VALUE     an extra env var for the flow scripts, repeatable (ids, not secrets: one whose
                      name says KEY, TOKEN, SECRET, PASS, COOKIE, AUTH, CREDENTIAL, PRIVATE or
                      SESSION is refused, except settings like true; secrets go in .env.qa).
                      QA_REUSE_<THING>=<id> is a build-only reuse switch: needs --only <one id>,
                      and the run is a \`build run (reused state)\`, never frozen.
                      A script sees the shell's variables, then .env.qa, then --env: the last one wins

Building scripts and running QA are separate. A QA run (no --only, or several --only ids) runs
the built scripts (\`ok\` in \`qagaze flows\`) and skips the rest: missing-script, unstamped, drift,
edited and no-spec as \`not built\`, stale as \`spec changed, rebuild\`. It never refuses and exits
non-zero only on real failures (with --strict, unbuilt flows fail the gate too). \`--only <one id>\`
runs that flow whatever its state, for building and fixing a script. Any run skips a flow with a
\`requires\` name that has no value (.env.qa, the shell or --env) before its first step.
\`qagaze plan\` lists what a run skips and why.

results.json records the script hashes used and \`frozen: true\` when every flow that ran was built
and no script or flow file changed during the run.

Building a costly flow: once a run has made the costly item (a generated deck, an upload), iterate
the later steps against it with \`--only <id> --env QA_REUSE_<THING>=<id>\`; the script skips the
steps that create it. The final recorded run and every QA run go without a reuse switch.

A failed soft check lets the flow go on, but the flow and the gate still fail.

Flows run in \`after\` order (ties by id). A flow whose \`after\` flow broke off, was stopped or was
skipped is skipped too (one that got to its end, soft failures or not, doesn't hold it back). \`--only\`
runs just the named flows, so name the earlier ones too to run a whole chain.

While it runs: one line per finished step, <run>/live.md and <run>/live.jsonl stay current;
\`qagaze watch latest --follow\` follows it, \`qagaze stop latest\` stops the running flow.

Exit: 0 all scripted checks passed (skipped unbuilt flows don't count) or every flow was skipped
(NOTHING TESTED), 1 a check failed, a flow was stopped, or (--strict) a flow isn't built or nothing
was tested, 2 usage/config or another run is going in this repo, 3 app not reachable (it didn't
start, or didn't come back after a restart).`;

export async function cmdRun(argv) {
  const args = parseArgs(argv, { only: "list", tag: "list", headed: "bool", headless: "bool", "skip-start": "bool", "keep-app": "bool", "fail-fast": "bool", strict: "bool", env: "multi", url: "string", mode: "string", help: "bool" }, { hint: (ids) => `did you mean --only ${ids.join(",")}?` });
  if (args.help) return console.log(RUN_HELP), 0;
  const setup = readSetup(args);
  const { qaDir, config, envFile } = setup;
  const extraEnv = parseExtraEnv(args.env ?? [], { only: args.only, redactEnv: config.redactEnv });
  if (args.mode !== undefined && modeProblem(args.mode)) throw new UsageError(`--mode: ${modeProblem(args.mode)}`);
  const mode = args.mode ?? config.mode;

  // A QA run runs the built (`ok`) scripts and skips the rest; it never builds and never refuses.
  // `--only <one id>` is build iteration (section C of the playbook), so it runs the script whatever its state.
  const building = isBuildRun(args.only);
  const wanted = selectFlows(orderFlows(listFlows(qaDir)), { only: args.only, tag: args.tag });
  const flows = building ? wanted.filter((f) => f.script) : wanted;
  if (!flows.length) throw new UsageError(wanted.length ? `no scripts to run; flows without a script: ${wanted[0].id} (write qagaze/scripts/<id>.flow.mjs)` : "no flows selected");

  // What this run leaves out and why: switched off, not built, the mode, --url, a missing name, or after one of those.
  const leftOut = leftOutFlows(flows, { config, mode, envFile, extraEnv, building });
  const leftFor = (kind) => flows.filter((f) => leftOut.get(f.id)?.kind === kind).map((f) => f.id);
  for (const f of flows) if (f.restart === "before" && !leftOut.has(f.id)) restartPlan(config, f.id); // config error: exit 2 before anything runs
  if (!existsSync(path.join(qaDir, "lib", "qa.mjs"))) throw new UsageError("qagaze/lib/qa.mjs is missing, and every flow script imports it: run `qagaze update`");
  const old = versionProblem(qaDir);
  if (old) console.log(c.yellow(`warning: ${old}`));
  const t = await startRun("run", args, setup, {
    flows,
    mode,
    extraEnv,
    flags: { only: args.only ?? null, tag: args.tag ?? null, failFast: !!args["fail-fast"], strict: !!args.strict },
    own: {
      // The flows the mode (modes.mjs) left out, and the ones switched off.
      skippedByMode: leftFor("mode"),
      disabled: leftFor("disabled"),
      // The scripts and flow specs this run used (sha256, 12 hex), checked again when it ends.
      scripts: hashFlows(wanted, qaDir),
      // Selected flows that weren't built; `skipped: false` only for a single `--only` flow run while building.
      unbuilt: wanted.filter((f) => f.state !== "ok").map((f) => ({ id: f.id, state: f.state, skipped: !building })),
      // The ids a QA run skipped because their script isn't built (the report's "Not built" line).
      notBuilt: leftFor("unbuilt"),
      // --env KEY=VALUE pairs passed to the scripts (ids, never secrets), and whether one is a QA_REUSE_* build switch.
      env: extraEnv,
      reuse: Object.keys(extraEnv).some(isReuseKey),
    },
  });
  const { run } = t;
  if (run.reuse) console.log(c.yellow(`build run (reused state): ${reuseSwitches(run)}; not a QA result`));
  console.log(c.dim(`mode ${mode}: ${MODE_TEXT[mode]}`));
  const running = flows.filter((f) => !leftOut.has(f.id));
  const risky = modeWarning(mode, config.app.baseUrl, running);
  if (risky) console.log(c.yellow(`warning: ${risky}`));
  for (const f of flows.filter((f) => leftOut.has(f.id))) {
    const { kind, why } = leftOut.get(f.id);
    const strict = args.strict && kind === "unbuilt";
    console.log(c.yellow(`${strict ? "error" : "skip"}: ${f.id}: ${why}${kind === "unbuilt" ? ` (${f.state})` : ""}${strict ? "; fails the gate (--strict)" : ""}`));
  }
  for (const f of running) {
    if (f.state === "stale" || f.state === "unstamped") console.log(c.yellow(`warning: ${f.id}: script is ${f.state} (flow spec changed or never stamped); regenerate it and run \`qagaze stamp ${shq(f.id)}\``));
    if (f.state === "drift") console.log(c.yellow(`warning: ${f.id}: script drift (its steps don't match flows/${path.basename(f.spec)}: ${f.drift[0]}); fix it and run \`qagaze stamp ${shq(f.id)}\``));
    if (f.state === "edited") console.log(c.yellow(`warning: ${f.id}: script edited since its stamp; run \`qagaze stamp ${shq(f.id)}\` when it's right`));
  }

  await runFlows(t, leftOut);
  // Frozen: every flow that ran was built and no script or spec changed while the run went on, so the
  // results come from the saved scripts and nothing was fixed mid-run. Skipped unbuilt flows don't count.
  run.changedDuringRun = changedFiles(run.scripts, hashFlows(wanted, qaDir));
  run.frozen = !run.reuse && !run.unbuilt.some((u) => !u.skipped) && run.changedDuringRun.length === 0;
  return endRun(t);
}

/** What `run` and `crawl` read before anything else. Throws a UsageError. */
export function readSetup(args) {
  if (args.headed && args.headless) throw new UsageError("--headed and --headless: pick one");
  const qaDir = findQaDir();
  const config = withUrl(loadConfig(qaDir), args.url);
  if (!args["skip-start"]) checkAppCwd(config, qaDir);
  return { qaDir, config, envFile: parseEnvFile(path.join(qaDir, ".env.qa")) };
}

/**
 * The start `run` and `crawl` share: the browser and the lock (the last usage errors), the run dir with its live files, and
 * the `run` part of results.json, to which each command adds its `flags` and its `own` fields. From here on guardRun()
 * cleans up, however the run ends. Returns what runFlows() and endRun() work with.
 */
export async function startRun(kind, args, { qaDir, config, envFile }, { flows, mode = config.mode, extraEnv, flags, own }) {
  const secrets = secretValues(envFile, config, { env: process.env, flows: listFlows(qaDir) });
  const hidden = Object.keys(envFile).filter((k) => envFile[k] && process.env[k] && process.env[k] !== envFile[k] && !(k in extraEnv) && k !== "QA_HEADED");
  if (hidden.length) console.log(c.yellow(`note: ${hidden.join(", ")}: set in the shell and in qagaze/.env.qa; .env.qa wins`));
  const headed = resolveHeaded({ args, config, envFile });
  const display = headed ? displayCheck({ env: { ...process.env, ...envFile } }) : null;
  if (display && !display.ok) console.log(c.yellow(`warning: ${display.message}; ${display.fix}`));
  const browser = await resolveBrowser(config);
  const repoDir = path.dirname(qaDir);
  const reportsDir = path.join(qaDir, "reports");
  const { unlock, saveApp } = await lockRuns(reportsDir, { cleanUp: !args["skip-start"] && !config.urlOverride });
  redactKilled(reportsDir, secrets);
  const { runId, runDir } = newRunDir(reportsDir, git(["rev-parse", "--short", "HEAD"], repoDir));
  mkdirSync(path.join(runDir, "logs"), { recursive: true });
  // live.jsonl exists before `latest` points here, so `qagaze watch latest` never sees a half-made run.
  const live = new LiveLog(runDir, { runId, total: flows.length });
  relinkLatest(reportsDir, runId);
  const run = {
    id: runId,
    kind,
    startedAt: new Date().toISOString(),
    repo: path.basename(repoDir),
    ...gitState(repoDir),
    baseUrl: config.app.baseUrl,
    // What this run was allowed to change (modes.mjs).
    mode,
    tool: PKG.version,
    engine: engineVersion(),
    browser: browser.path ?? "playwright chromium",
    restarts: [],
    flags: { headed, ...flags },
    // Automatic checks after every step (qa.config.json `checks`) and how they count toward the gate.
    checks: config.checks,
    // Page budgets from qa.config.json (a flow's front matter can override them; see flow.budgets).
    budgets: config.budgets,
    trace: config.browser.trace === "off" ? "off" : "on-failure",
    ...own,
  };
  console.log(`run dir: ${runDir}`);
  const app = args["keep-app"] ? {} : { save: saveApp }; // the app's handle (app.mjs), filled in as soon as app.start runs
  const close = guardRun({ config, qaDir, runDir, live, secrets, app, keepApp: args["keep-app"], unlock });
  return { args, qaDir, config, envFile, extraEnv, mode, flows, secrets, headed, display, browser, runDir, live, run, app, close, results: [], appStartMs: null };
}

/**
 * What guardRun() does at the end of a run, for a last run that was killed (kill -9) before it could: what the app and the
 * browser wrote there still has its secrets. Only such a run still has its runner.pid.
 */
function redactKilled(reportsDir, secrets) {
  let dir;
  try {
    dir = resolveRunDir(path.join(reportsDir, "latest"), { marker: RUNNER_PID });
  } catch {
    return;
  }
  if (runState(dir) === "running") return; // somebody deleted its lock
  const traces = path.join(dir, "traces");
  for (const f of existsSync(traces) ? readdirSync(traces) : []) keepTrace(dir, `traces/${f}`, secrets, { line: (m) => console.log(c.yellow(m)) });
  const { files, redactions } = scrubDir(dir, secrets);
  clearRunFiles(dir);
  if (redactions) console.log(c.yellow(`scrub: the last run was killed; redacted ${redactions} secret occurrence(s) in ${files} of its file(s)`));
}

/**
 * Start the app, run each flow or skip it (`leftOut`: id -> { why }), end the app. The results go to `t.results`. When the
 * app doesn't start or come back, `run.appError` says so and the flows that didn't get their turn are in the results too.
 */
export async function runFlows(t, leftOut = new Map()) {
  const { args, qaDir, runDir, config, secrets, live, run, app, flows, results } = t;
  // A result's events were redacted on arrival; the rest of it (title, spec steps, a reason) comes from files.
  const record = (r) => {
    r = { ...scrubValue({ ...r, events: [] }, secrets), events: r.events };
    results.push(r);
    live.flowResult(r);
    return r;
  };
  try {
    // Every flow is skipped anyway: don't build and start the app for nothing.
    if (flows.some((f) => !leftOut.has(f.id))) {
      const began = Date.now();
      await ensureApp(config, qaDir, runDir, { skipStart: args["skip-start"], handle: app });
      noteReused(run, app, config, args["skip-start"]);
      t.appStartMs = Date.now() - began;
    }
    const outcomes = new Map();
    for (const [i, f] of flows.entries()) {
      live.flowBegin(scrubValue({ id: f.id, title: f.title }, secrets), i + 1);
      const blocker = () => {
        if (stopAllRequested(runDir)) run.stoppedAll = true;
        return run.stoppedAll ? "run stopped (qagaze stop --all)" : leftOut.get(f.id)?.why ?? afterBlocker(f, outcomes);
      };
      let blocked = blocker();
      if (!blocked && f.restart === "before") {
        const r = await restartApp(config, qaDir, runDir, app, { flowId: f.id, log: (m) => console.log(c.dim(m)) });
        const line = `restarted app before ${f.id} (${Math.round(r.ms / 1000)}s)`;
        run.restarts.push({ before: f.id, how: r.how, ms: r.ms, line });
        console.log(c.dim(`${line} with ${r.how}`));
        blocked = blocker(); // a restart takes long enough to be told to stop
      }
      console.log(`${c.dim("▶")} ${f.id}`);
      const r = record(blocked ? skippedResult(f, blocked, qaDir) : await runFlow(f, t));
      outcomes.set(f.id, r.softFailed ? "passed" : r.status); // it got to its end, so what later flows build on is there
      console.log(flowLine({ flow: f.id, status: r.status, ms: r.ms, error: r.error }));
    }
  } catch (e) {
    if (e.code !== 3) throw e;
    console.error(failureText(e, secrets));
    // After a failed restart, the first of the flows that are left is the one that asked for it.
    run.appError = t.appStartMs === null ? "start" : "restart";
    const left = flows.slice(results.length).map((f) => skippedResult(f, leftOut.get(f.id)?.why ?? `not run: ${e.message}`, qaDir));
    if (run.appError === "restart") Object.assign(left[0], { status: "error", error: e.message });
    left.forEach(record);
  } finally {
    await endApp(config, qaDir, runDir, app, { keep: args["keep-app"] });
  }
}

/** The end `run` and `crawl` share: write the run's outputs, close it and print the result. Returns the exit code. */
export function endRun(t, crawl) {
  const { runDir, results, secrets, config } = t;
  // Redacted before it's compared with earlier runs, whose results.json is redacted too.
  const run = scrubValue(t.run, secrets);
  run.finishedAt = new Date().toISOString();
  run.durationMs = Date.now() - Date.parse(run.startedAt);
  run.timing = { totalMs: run.durationMs, appStartMs: t.appStartMs, restartsMs: run.restarts.reduce((n, x) => n + x.ms, 0), flows: results.map((r) => ({ id: r.id, status: r.status, ms: r.ms })) };
  run.previousRun = findPreviousRun(t.qaDir, run);
  const { gate, flows } = buildRunOutputs({ runDir, run, flows: results, crawl, appFailed: !!run.appError, strict: !!run.flags.strict, ignoreRequests: config.ignoreRequests });
  const scrub = t.close(gate);
  if (scrub.redactions) console.log(c.yellow(`scrub: redacted ${scrub.redactions} secret occurrence(s) in ${scrub.files} file(s)`));

  console.log(`\n${gateTitle(gate)}  ${gateCounts(gate)}`);
  if (nothingRan({ flows, gate })) console.log(c.yellow(`warning: ${NOTHING_RAN}, so this run says nothing about the app${run.kind === "run" ? " (`qagaze plan` lists why)" : ""}`));
  if (crawl) console.log(`crawl:   ${crawlLine(crawl)}`);
  for (const x of crawl ? crawlNotes(crawl) : []) console.log(c.yellow(`note:    ${x}`));
  console.log(`time:    ${timingLine(run.timing)}`);
  if (run.reuse) console.log(c.yellow(`build run (reused state): ${reuseSwitches(run)}; the final recorded run goes without it`));
  if (run.changedDuringRun.length) console.log(c.yellow(`warning: scripts changed during the run: ${run.changedDuringRun.join(", ")} (not a frozen run; run again for a result from the saved scripts)`));
  console.log(`report:  ${path.join(runDir, "report.html")}`);
  if (flows.some((f) => f.steps.length)) console.log(`review:  ${path.join(runDir, "review.md")}  (agent: judge every ${crawl ? "page" : "step"}, then write judgments.json and run \`qagaze report\`)`);
  const nb = notBuiltLine(run);
  if (nb) console.log(`\n${nb}`);
  if (run.appError) return 3;
  return gate.status === "passed" || (gate.status === "nothing-tested" && !gate.strict) ? 0 : 1;
}

/** What the code under test is: { branch, sha, dirty }, each null when git can't say. */
export function gitState(repoDir) {
  const changes = git(["status", "--porcelain"], repoDir);
  return { branch: git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir), sha: git(["rev-parse", "HEAD"], repoDir), dirty: changes === null ? null : changes !== "" };
}

/**
 * The app was up already although app.start could have started it: the result may be about other code than the branch
 * it names. Without app.start, or with --url or --skip-start, running it is the user's part and there's nothing to warn about.
 */
function noteReused(run, app, config, skipStart) {
  if (!app.reused || !config.app.start || skipStart) return;
  run.appReused = true;
  console.log(c.yellow(`warning: the app was already up; ${reusedLine(run)}`));
}

/** The harness env for qa.config.json `checks` and `browser.trace` (QA_A11Y, QA_A11Y_IMPACT, QA_TRACE). */
export function checksEnv(config) {
  return {
    QA_A11Y: config.checks.a11y,
    QA_A11Y_IMPACT: config.checks.a11yImpact,
    QA_TRACE: config.browser.trace === "off" ? "off" : "on-failure",
  };
}

let currentFlow = null; // { pid, trace } of the harness running now, for the signal handler
let interrupted = false; // a signal handler is ending the run: no other flow may start

const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

/**
 * However a run or crawl ends, it leaves no app, lock or secret behind. Ctrl-C, a kill, a closed terminal or a crash ends the
 * flow, stops the app QAGaze started and exits. Returns close(gate), for the normal end: the run's files are complete, so
 * redact them, release the lock and mark the run ended. On any other way out it runs on exit, without a gate.
 */
function guardRun({ config, qaDir, runDir, live, secrets, app, keepApp, unlock }) {
  let scrub = null;
  const close = (gate) => {
    if (scrub) return scrub;
    scrub = { files: 0, redactions: 0 }; // only once, also when it fails
    try {
      if (currentFlow) rmSync(currentFlow.trace, { force: true }); // cut off before keepTrace(): it can hold a password
      scrub = scrubDir(runDir, secrets);
    } finally {
      unlock();
      // Last, because `qagaze watch` says now that the run is over: the files are clean and the next run can start.
      gate ? live.runEnd(gate) : live.interrupted();
      clearRunFiles(runDir);
    }
    return scrub;
  };
  const end = async (why, code) => {
    if (interrupted) return; // a second Ctrl-C: already on it
    interrupted = true;
    console.error(c.yellow(`${why}: ending the run${app.started && !keepApp ? " and stopping the app" : ""}`));
    if (app.started && keepApp) console.error(c.yellow(keptLine(config, app)));
    try {
      await Promise.all([endGroup(currentFlow?.pid, 5000), !keepApp && stopApp(config, qaDir, app)]);
    } finally {
      process.exit(code);
    }
  };
  for (const [sig, code] of Object.entries(SIGNAL_EXIT)) process.on(sig, () => end(sig, code));
  process.on("uncaughtException", (e) => end(errorText(e), 1));
  process.on("exit", () => close());
  return close;
}

/**
 * One run or crawl at a time per QA folder: they share the app, `latest` and the test data. run.lock names this process and,
 * through saveApp(pids), the app it started, so the next run can end an app that a killed run (kill -9) left up (`cleanUp`).
 * Returns { unlock, saveApp }.
 */
export async function lockRuns(reportsDir, { cleanUp = true } = {}) {
  const file = path.join(reportsDir, "run.lock");
  const withStart = (pid) => ({ pid, start: startOf(pid) });
  const me = withStart(process.pid);
  let app = [];
  mkdirSync(reportsDir, { recursive: true });
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify({ ...me, app }), { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const old = readJson(file);
    let held;
    try {
      held = old?.pid ? pidAlive(old.pid) && (startOf(old.pid) ?? old.start) === old.start : Date.now() - statSync(file).mtimeMs < 2000; // unreadable: another run is writing it right now
    } catch {
      continue; // released in this moment
    }
    // Left by a run that was killed: of the runs that see it now, the one that makes this file takes it over.
    const claim = `${file}.${old?.pid}`;
    try {
      if (!held) writeFileSync(claim, "", { flag: "wx" });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      held = true;
    }
    if (held) {
      let dir = path.join(reportsDir, "runs");
      try {
        dir = resolveRunDir("latest", { marker: LIVE_JSONL });
      } catch {}
      throw new UsageError(
        `a run is already going in this repo: ${dir}; wait for it (\`qagaze watch latest --follow\`) or end it (\`qagaze stop latest --all\`). ` +
          `If no run is going, delete ${file}`,
      );
    }
    try {
      if (!isDeepStrictEqual(readJson(file), old)) continue; // another run was faster, and this is its lock
      app = old?.app ?? [];
      writeFileSafe(file, JSON.stringify({ ...me, app }));
      break;
    } finally {
      rmSync(claim);
    }
  }
  const saveApp = (pids) => {
    try {
      writeFileSafe(file, JSON.stringify({ ...me, app: pids.map(withStart) }));
    } catch {} // a full disk: it only matters if this run is killed
  };
  for (const { pid, start } of app) {
    if (!groupAlive(pid)) continue;
    const ours = start && startOf(pid) === start; // else the number may be another program's by now
    console.log(c.yellow(ours ? `the last run was killed and left its app running (process ${pid})${cleanUp ? ": ending it" : ""}` : `warning: the last run was killed and its app may still be up. Process group ${pid} can't be told apart from another program, so it was left alone`));
    if (ours && cleanUp) await endGroup(pid);
  }
  if (app.length) saveApp([]);
  return { unlock: () => rmSync(file, { force: true }), saveApp };
}

const SECRET_KEY = /KEY|TOKEN|SECRET|PASSWORD/i; // refused whatever the value
// Set by the runner itself (QA_RUN_DIR, QA_FLOW_ID, QA_BROWSER_PATH, …): not overridable with --env.
const RESERVED_KEY = /^QA_(?!REUSE_)/;
export const isReuseKey = (k) => k.startsWith("QA_REUSE_");
/** Build iteration: exactly one flow named with --only. Anything else is a QA run. */
export const isBuildRun = (only) => only?.length === 1;

/**
 * `--env KEY=VALUE` values → { KEY: VALUE }. Refuses reserved keys, a reuse switch in a QA run, and what would be a secret in
 * .env.qa: these values are kept with the run and in the bug ledger, which is committed.
 */
export function parseExtraEnv(pairs, { only, redactEnv = [] } = {}) {
  const out = {};
  for (const p of pairs) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(p);
    if (!m) throw new UsageError(`--env ${p}: expected KEY=VALUE`);
    const [, k, v] = m;
    if (SECRET_KEY.test(k) || secretValues({ [k]: v }, { redactEnv }).length) throw new UsageError(`--env ${k}: looks like a secret, by its name; it would be kept in results.json and the bug ledger. Put secrets in qagaze/.env.qa, or use another name`);
    if (RESERVED_KEY.test(k)) throw new UsageError(`--env ${k}: names that start with QA_ are QAGaze's own (except QA_REUSE_…): use another one, like ${k.replace("QA_", "TEST_")}; for one of QAGaze's settings there's a run flag or qa.config.json`);
    out[k] = v;
  }
  const reuse = Object.keys(out).filter(isReuseKey);
  if (reuse.length && !isBuildRun(only))
    throw new UsageError(`--env ${reuse.join(", ")}: a reuse switch is for building one flow (--only <id>); a QA run, and the final recorded run, make their own state`);
  return out;
}

async function runFlow(flow, { args, qaDir, runDir, config, envFile, extraEnv, secrets, browser, headed, display, mode, live }) {
  const env = {
    ...process.env,
    // An empty line in .env.qa is a placeholder: it doesn't hide the shell's value.
    ...Object.fromEntries(Object.entries(envFile).filter(([k, v]) => v !== "" || !process.env[k])),
    ...extraEnv,
    QA_RUN_DIR: runDir,
    QA_FLOW_ID: flow.id,
    QA_BASE_URL: config.app.baseUrl,
    QA_FLOW_TIMEOUT: String(flow.timeout ?? config.flowTimeout),
    QA_VIEWPORT_WIDTH: String(config.browser.viewport?.width ?? 1366),
    QA_VIEWPORT_HEIGHT: String(config.browser.viewport?.height ?? 900),
    QA_HEADED: headed ? "1" : "",
    QA_MODE: mode,
    QA_IGNORE_REQUESTS: JSON.stringify(config.ignoreRequests),
    QA_REDACT: JSON.stringify(secrets), // for the names of the files the flow writes
  };
  delete env.QA_BROWSER_PATH;
  if (browser.path) env.QA_BROWSER_PATH = browser.path;
  if (args["fail-fast"]) env.QA_FAIL_FAST = "1";
  else delete env.QA_FAIL_FAST;
  if (headed && display) Object.assign(env, display.env); // e.g. an auto-detected Xwayland XAUTHORITY
  if (config.maskSelectors.length) env.QA_MASK_SELECTORS = config.maskSelectors.join("||");
  Object.assign(env, checksEnv(config));

  let timeoutMs = durationMs(flow.timeout ?? config.flowTimeout) + RUNNER_GRACE_MS;
  const started = Date.now();
  // The harness prints QA_EVENT lines on stdout as they happen; everything else (its own output,
  // the script's console.log, Playwright's warnings) goes to logs/<flow>.log.
  const events = [];
  const stderrLines = []; // the last ones, for the error of a harness that died
  mkdirSync(path.join(runDir, "logs"), { recursive: true });
  const log = flowLog(path.join(runDir, "logs", `${flow.id}.log`), secrets);
  const trace = `traces/${flow.id}.zip`;
  let setLimit = () => {};
  const onLine = (line, stream) => {
    if (interrupted) return; // the step that Ctrl-C cut off didn't fail
    const raw = stream === "stdout" ? qaEventFromLogLine(line) : null;
    if (raw) {
      // Redacted on arrival: results.json, the reports and the logs are all made from these.
      const ev = scrubValue(raw, secrets);
      if (ev.type === "flow-start" && ev.timeoutMs) setLimit(ev.timeoutMs + RUNNER_GRACE_MS);
      events.push(ev);
      live.event(ev);
    } else if (line.trim()) {
      log.line(stream === "stderr" ? `[stderr] ${line}` : line);
      if (stream === "stderr" && stderrLines.push(line) > 200) stderrLines.shift();
    }
  };
  const { code, signal, timedOut } = await new Promise((resolve) => {
    // Own process group: `qagaze stop` and timeouts end the harness together with its browser.
    const child = spawn(process.execPath, [HARNESS, flow.script], { cwd: path.dirname(flow.script), env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    currentFlow = { pid: child.pid, trace: path.join(runDir, trace) };
    if (child.pid) writeFlowPid(runDir, child.pid, flow.id);
    const out = lineSplitter((l) => onLine(l, "stdout"));
    const err = lineSplitter((l) => onLine(l, "stderr"));
    child.stdout.setEncoding("utf8"); // a character split over two chunks stays whole
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", out.push);
    child.stderr.on("data", err.push);
    let timedOut = false;
    let timer;
    // The flow's own `timeout` option can ask for more than the config: flow-start says what it is.
    setLimit = (ms) => {
      timeoutMs = ms;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid, "SIGTERM");
        setTimeout(() => killTree(child.pid, "SIGKILL"), 10_000).unref();
      }, ms);
    };
    setLimit(timeoutMs);
    let drain;
    let finished = false;
    const done = (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(drain);
      out.flush();
      err.flush();
      if (interrupted) return; // the signal handler ends everything; the run goes no further
      currentFlow = null;
      clearFlowPid(runDir);
      resolve({ code, signal, timedOut });
    };
    child.on("error", (e) => {
      log.line(`[runner] ${e.message}`);
      done(null, null);
    });
    child.on("close", done);
    // A process the script started and left running (a mock server) holds the pipes open, so `close` never comes.
    child.on("exit", (code, signal) => {
      drain = setTimeout(() => {
        log.line("[runner] the script left a process running; ended it");
        try {
          process.kill(-child.pid, "SIGTERM"); // the group only: the harness's own pid is free again
        } catch {}
        child.stdout.destroy();
        child.stderr.destroy();
        done(code, signal);
      }, 2000);
    });
  });
  const ms = Date.now() - started;
  const stopped = takeStop(runDir, flow.id);
  const end = events.find((e) => e.type === "flow-end");
  const traceZip = keepTrace(runDir, trace, secrets, log);

  // Artifacts: the runtime saved them itself (artifact() and download()); the events say where.
  const artifacts = events
    .filter((e) => e.type === "artifact")
    .map((e) => ({ name: e.name, step: e.index, url: e.url, path: e.path, bytes: e.bytes, status: e.status, contentType: e.contentType, error: e.error }))
    .map((a) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)));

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
    error = scrubText(firstMeaningful(stderrLines.join("\n")) || `the harness exited ${code ?? signal} without running the flow (script error?)`, secrets).text;
  } else {
    status = end.status;
    error = end.error;
  }
  if (!stopped) {
    // A step that began and never reported: the flow hung in it, or went on without waiting for it.
    const open = events.filter((e) => e.type === "step-start" && !events.some((s) => s.type === "step" && s.index === e.index));
    if (open.length && (status === "passed" || status === "skipped")) {
      status = "error";
      error = `step ${open[0].index} "${open[0].name}" never finished: is \`await\` missing before step()?`;
    }
    const shot = `screens/${flow.id}/flow-error.png`;
    for (const { index, name, expect, t } of open) {
      const ev = { type: "step", flow: flow.id, index, name, status: "failed", error: `didn't finish: ${error}`, ms: Math.max(0, (end?.t ?? Date.now()) - t), expect, ...(existsSync(path.join(runDir, shot)) ? { screenshot: shot } : {}) };
      events.push(ev);
      live.event(ev);
    }
  }
  // A soft failure lets the flow go on; it's still a failed check (and so is one before a skip()).
  const bad = events.filter((e) => e.type === "step" && e.status === "failed");
  const softFailed = status === "passed" && bad.length > 0;
  if (bad.length && status !== "error" && status !== "stopped") {
    const more = bad.length > 1 ? ` (and ${bad.length - 1} more failed step${bad.length > 2 ? "s" : ""}: ${bad.slice(1).map((e) => `#${e.index}`).join(", ")})` : "";
    if (status !== "failed" || /^step \d+ "/.test(error ?? "")) error = `step ${bad[0].index} "${bad[0].name}"${more}: ${bad[0].error}`;
    status = "failed";
  }
  log.end(`\n--- harness exited ${code ?? signal ?? "?"} after ${ms} ms ---`);
  return {
    id: flow.id,
    title: events.find((e) => e.type === "flow-start")?.title ?? flow.title,
    tags: flow.tags,
    spec: flow.spec ? path.relative(qaDir, flow.spec) : null,
    script: path.relative(qaDir, flow.script),
    scriptState: flow.state,
    specSteps: flow.specSteps ?? [],
    status,
    softFailed, // only soft failures: the flow got to its end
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
 * The trace a failed flow kept, with the secrets redacted inside the zip (a trace records typed
 * values and request bodies). A trace that can't be scrubbed is deleted rather than kept with a secret.
 */
function keepTrace(runDir, rel, secrets, log) {
  const file = path.join(runDir, rel);
  if (!existsSync(file)) return undefined;
  try {
    scrubZip(file, secrets);
    return rel;
  } catch (e) {
    rmSync(file, { force: true });
    log.line(`[runner] trace ${rel} deleted: couldn't scrub it (${e.message})`);
    return undefined;
  }
}

/**
 * logs/<flow>.log, written line by line: already redacted if the run is interrupted, and cut at LOG_CAP, so a
 * script that prints without end can't use up the runner's memory.
 */
function flowLog(file, secrets) {
  const fd = openSync(file, "w");
  let size = 0;
  return {
    line(text) {
      if (size > LOG_CAP) return;
      const line = `${scrubText(text, secrets).text}\n`;
      size += line.length;
      appendFileSync(fd, size > LOG_CAP ? `[runner] output truncated at ${LOG_CAP / 1024 / 1024} MB\n` : line);
    },
    end(text) {
      appendFileSync(fd, `${text}\n`);
      closeSync(fd);
    },
  };
}

/** Calls `onLine` for each complete line of a stream; `flush()` hands over the last partial line. */
function lineSplitter(onLine) {
  let partial = "";
  return {
    push(chunk) {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop();
      if (partial.length > MAX_LINE && !partial.startsWith("QA_EVENT ")) partial = partial.slice(0, MAX_LINE);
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

/** { id: { script, spec } } content hashes (null when the file is missing), paths relative to qaDir. */
function hashFlows(flows, qaDir) {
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
  // The pinned version: each Playwright has its own Chromium build and looks for no other.
  throw new UsageError(`no Chromium found: run \`npx -y playwright@${playwrightVersion() ?? "latest"} install chromium\`, or set browser.executablePath in qa.config.json`);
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
function engineVersion() {
  const v = playwrightVersion();
  return v ? `playwright ${v}` : "playwright";
}

function relinkLatest(reportsDir, runId) {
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
