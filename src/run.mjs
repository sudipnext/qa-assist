// `qa-assist run`: boot the app, run every selected k6 script, collect evidence into a run dir.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, lstatSync, readlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureLogs, ensureApp, restartApp, restartPlan, stopApp } from "./app.mjs";
import { afterBlocker, listFlows, orderFlows, parseDuration, selectFlows } from "./flows.mjs";
import { buildRunOutputs } from "./collect.mjs";
import { clearK6Pid, clearRunFiles, flowLine, killTree, lineTail, LiveLog, qaEventFromLogLine, stopAllRequested, takeStop, writeK6Pid } from "./live.mjs";
import { scrubDir, scrubText } from "./scrub.mjs";
import { c, displayCheck, findBrowser, findQaDir, git, loadConfig, parseArgs, parseEnvFile, PKG, resolveHeaded, secretValues, stamp, UsageError, which } from "./util.mjs";

export const RUN_HELP = `qa-assist run [options]

  --only <ids>        comma-separated flow ids
  --tag <tags>        only flows with one of these tags
  --headed            show the browser for this run
  --headless          hide the browser for this run
                      (default: QA_HEADED in the env or .env.qa, else qa.config.json browser.headed;
                      --load is always headless)
  --skip-start        don't start the app; fail if it isn't up
  --keep-app          leave the app running if qa-assist started it
  --fail-fast         end each flow at its first failed step (soft steps too)
  --load              run the flows as a load test (no per-step screenshots)
  --vus <n>           load: virtual users (default qa.config.json load.vus)
  --duration <d>      load: e.g. 30s, 2m (default load.duration)

Flows run in \`after\` order (ties by id). A flow whose \`after\` flow didn't pass is skipped;
\`--only\` runs just the named flows, so name the earlier ones too to run a whole chain.

While it runs: one line per finished step, <run>/live.md and <run>/live.jsonl stay current;
\`qa-assist watch latest --follow\` follows it, \`qa-assist stop latest\` stops the running flow.

Exit: 0 all scripted checks passed, 1 a check failed or a flow was stopped, 2 usage/config,
3 app not reachable.`;

export async function cmdRun(argv) {
  const args = parseArgs(argv, { only: "list", tag: "list", headed: "bool", headless: "bool", "skip-start": "bool", "keep-app": "bool", "fail-fast": "bool", load: "bool", vus: "string", duration: "string", help: "bool" });
  if (args.help) return console.log(RUN_HELP), 0;
  if (args.headed && args.headless) throw new UsageError("--headed and --headless: pick one");
  const qaDir = findQaDir();
  const repoDir = path.dirname(qaDir);
  const config = loadConfig(qaDir);
  if (!which("k6")) throw new UsageError("k6 not found on PATH (https://grafana.com/docs/k6/latest/set-up/install-k6/)");

  const allFlows = orderFlows(listFlows(qaDir));
  const flows = selectFlows(allFlows, { only: args.only, tag: args.tag });
  const notRun = allFlows
    .filter((f) => !flows.includes(f))
    .filter((f) => (!args.only?.length || args.only.includes(f.id)) && (!args.tag?.length || f.tags.some((t) => args.tag.includes(t))))
    .map((f) => ({ id: f.id, title: f.title, reason: f.state }));
  if (!flows.length) {
    const missing = notRun.filter((f) => f.reason === "missing-script").map((f) => f.id);
    throw new UsageError(missing.length ? `no scripts to run; flows without a script: ${missing.join(", ")} (write qa-assist/scripts/<id>.k6.js)` : "no flows selected");
  }

  for (const f of flows) if (f.restart === "before") restartPlan(config, f.id); // config error: exit 2 before anything runs
  const envFile = parseEnvFile(path.join(qaDir, ".env.qa"));
  const secrets = secretValues(envFile, config);
  const mode = args.load ? "load" : "functional";
  const headed = resolveHeaded({ mode, args, config, envFile });
  const display = headed ? displayCheck({ env: { ...process.env, ...envFile } }) : null;
  if (display && !display.ok) console.log(c.yellow(`warning: ${display.message}; ${display.fix}`));
  const sha = git(["rev-parse", "--short", "HEAD"], repoDir);
  const runId = `${stamp()}-${sha ?? "nogit"}${args.load ? "-load" : ""}`;
  const reportsDir = path.join(qaDir, "reports");
  const runDir = path.join(reportsDir, "runs", runId);
  mkdirSync(path.join(runDir, "k6"), { recursive: true });
  // live.jsonl exists before `latest` points here, so `qa-assist watch latest` never sees a half-made run.
  const live = new LiveLog(runDir, { runId, secrets, total: flows.length });
  const previousRun = readLatest(reportsDir);
  relinkLatest(reportsDir, runId);

  const startedAt = new Date();
  const run = {
    id: runId,
    startedAt: startedAt.toISOString(),
    repo: path.basename(repoDir),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir),
    sha: git(["rev-parse", "HEAD"], repoDir),
    dirty: git(["status", "--porcelain"], repoDir) ? true : sha ? false : null,
    mode,
    baseUrl: config.app.baseUrl,
    tool: PKG.version,
    k6: k6Version(),
    previousRun,
    restarts: [],
    flags: { only: args.only ?? null, tag: args.tag ?? null, headed, load: !!args.load, failFast: !!args["fail-fast"], vus: args.vus ?? null, duration: args.duration ?? null },
  };
  console.log(`run dir: ${runDir}`);
  const onSignal = (sig) => {
    // k6 runs in its own process group (so `qa-assist stop` can end it with its browser); take it down with us.
    if (currentK6) killTree(currentK6, "SIGTERM");
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  for (const f of flows) if (f.state === "stale" || f.state === "unstamped")
    console.log(c.yellow(`warning: ${f.id}: script is ${f.state} (flow spec changed or never stamped); regenerate it and run \`qa-assist stamp ${f.id}\``));
  for (const f of flows) if (f.state === "drift")
    console.log(c.yellow(`warning: ${f.id}: script drift (its steps don't match flows/${path.basename(f.spec)}: ${f.drift[0]}); fix it and run \`qa-assist stamp ${f.id}\``));

  let app;
  let exitCode = 0;
  const results = [];
  try {
    app = await ensureApp(config, qaDir, runDir, { skipStart: args["skip-start"] });
    const browserPath = findBrowser(config);
    const outcomes = new Map(notRun.map((n) => [n.id, `not run: ${n.reason}`]));
    for (const [i, f] of flows.entries()) {
      live.flowBegin(f, i + 1);
      const blocked = stopAllRequested(runDir) ? "run stopped (qa-assist stop --all)" : afterBlocker(f, outcomes);
      if (!blocked && f.restart === "before") {
        const r = await restartApp(config, qaDir, runDir, app, { flowId: f.id, log: (m) => console.log(c.dim(m)) });
        app = r.handle;
        const line = `restarted app before ${f.id} (${Math.round(r.ms / 1000)}s)`;
        run.restarts.push({ before: f.id, how: r.how, ms: r.ms, line });
        console.log(c.dim(`${line} with ${r.how}`));
      }
      console.log(`${c.dim("▶")} ${f.id}`);
      const r = blocked ? skippedResult(f, blocked, qaDir) : await runFlow(f, { qaDir, runDir, config, envFile, mode, args, browserPath, headed, display, live });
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
  const out = buildRunOutputs({ runDir, run, flows: results, notRun, appFailed: exitCode === 3, ignoreRequests: config.ignoreRequests });
  live.runEnd(out.gate);
  clearRunFiles(runDir);
  const scrub = scrubDir(runDir, secrets);
  if (scrub.redactions) console.log(c.yellow(`scrub: redacted ${scrub.redactions} secret occurrence(s) in ${scrub.files} file(s)`));

  console.log(`\n${out.gate.status === "passed" ? c.green("GATE PASSED") : c.red(`GATE ${out.gate.status.toUpperCase()}`)}  ${out.gate.passed} passed, ${out.gate.failed} failed, ${out.gate.skipped} skipped${out.gate.stopped ? `, ${out.gate.stopped} stopped` : ""}${notRun.length ? `, ${notRun.length} not run` : ""}`);
  console.log(`report:  ${path.join(runDir, "report.html")}`);
  console.log(`review:  ${path.join(runDir, "review.md")}  (agent: judge every step, then write judgments.json and run \`qa-assist report\`)`);
  if (exitCode) return exitCode;
  return out.gate.status === "passed" ? 0 : 1;
}

let currentK6 = null; // pid of the k6 running now, for the signal handler

async function runFlow(flow, { qaDir, runDir, config, envFile, mode, args, browserPath, headed, display, live }) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "qa-assist-"));
  const logFile = path.join(tmp, "k6.json.log");
  const k6Args = [
    "run",
    "--quiet",
    "--log-format=json",
    `--log-output=file=${logFile}`,
    `--summary-export=${path.join(runDir, "k6", `${flow.id}.summary.json`)}`,
    flow.script,
  ];
  const env = {
    ...process.env,
    ...envFile,
    QA_RUN_DIR: runDir,
    QA_FLOW_ID: flow.id,
    QA_BASE_URL: config.app.baseUrl,
    QA_MODE: mode,
    QA_FLOW_TIMEOUT: String(flow.timeout ?? config.flowTimeout),
    QA_VIEWPORT_WIDTH: String(config.browser.viewport?.width ?? 1366),
    QA_VIEWPORT_HEIGHT: String(config.browser.viewport?.height ?? 900),
    K6_BROWSER_HEADLESS: headed ? "false" : "true",
  };
  if (args["fail-fast"]) env.QA_FAIL_FAST = "1";
  if (headed && display) Object.assign(env, display.env); // e.g. an auto-detected Xwayland XAUTHORITY
  if (config.maskSelectors.length) env.QA_MASK_SELECTORS = config.maskSelectors.join("||");
  if (mode === "load") {
    env.QA_VUS = String(args.vus ?? config.load.vus);
    env.QA_DURATION = String(args.duration ?? config.load.duration);
  }
  if (browserPath && !process.env.K6_BROWSER_EXECUTABLE_PATH) env.K6_BROWSER_EXECUTABLE_PATH = browserPath;
  for (const v of ["K6_CLOUD_TOKEN"]) delete env[v];

  const timeoutMs = durationMs(flow.timeout ?? config.flowTimeout) + 120_000 + (mode === "load" ? durationMs(env.QA_DURATION ?? "1m") : 0);
  const started = Date.now();
  // Live: tail k6's JSON log while it runs, so live.jsonl / live.md / stdout show each step as it ends.
  const tail = lineTail(logFile);
  const drain = (lines) => {
    for (const line of lines) {
      const ev = qaEventFromLogLine(line);
      if (ev) live.event(ev);
    }
  };
  const { code, output, timedOut } = await new Promise((resolve) => {
    // Own process group: `qa-assist stop` and timeouts end k6 together with the browser it launched.
    const child = spawn("k6", k6Args, { cwd: path.dirname(flow.script), env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    currentK6 = child.pid;
    if (child.pid) writeK6Pid(runDir, child.pid, flow.id);
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const poll = setInterval(() => drain(tail.poll()), 250);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, "SIGTERM");
      setTimeout(() => killTree(child.pid, "SIGKILL"), 10_000).unref();
    }, timeoutMs);
    const done = (code) => {
      clearTimeout(timer);
      clearInterval(poll);
      drain(tail.flush());
      currentK6 = null;
      clearK6Pid(runDir);
      resolve({ code, output, timedOut });
    };
    child.on("error", (e) => {
      output += `\n${e.message}`;
      done(null);
    });
    child.on("close", done);
  });
  const ms = Date.now() - started;
  const stopped = takeStop(runDir, flow.id);

  // Parse k6's JSON log: QA_EVENT lines are our events; everything else is k6's own logging.
  const events = [];
  const k6Lines = [];
  const raw = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      k6Lines.push({ level: "info", msg: line });
      continue;
    }
    const msg = String(rec.msg ?? "");
    if (msg.startsWith("QA_EVENT ")) {
      try {
        events.push(JSON.parse(msg.slice(9)));
        continue;
      } catch {}
    }
    k6Lines.push({ level: rec.level, msg, source: rec.source, time: rec.time });
  }
  rmSync(tmp, { recursive: true, force: true });

  // Artifacts: the runner downloads them with the cookies the script passed, then forgets the cookies.
  const artifacts = [];
  for (const ev of events.filter((e) => e.type === "artifact")) {
    const headers = ev.__secretHeaders ?? {};
    delete ev.__secretHeaders;
    const rel = path.join("artifacts", flow.id, ev.name);
    const a = { name: ev.name, step: ev.index, url: ev.url.replace(/\?.*$/, ""), path: rel };
    try {
      const res = await fetch(ev.url, { method: ev.method ?? "GET", headers, body: ev.body ? (typeof ev.body === "string" ? ev.body : JSON.stringify(ev.body)) : undefined, signal: AbortSignal.timeout(120_000) });
      a.status = res.status;
      a.contentType = res.headers.get("content-type");
      const buf = Buffer.from(await res.arrayBuffer());
      if (res.ok) {
        mkdirSync(path.join(runDir, "artifacts", flow.id), { recursive: true });
        writeFileSync(path.join(runDir, rel), buf);
        a.bytes = buf.length;
      } else {
        a.error = `HTTP ${res.status}`;
        delete a.path;
      }
    } catch (e) {
      a.error = e.message;
      delete a.path;
    }
    artifacts.push(a);
  }
  for (const e of events) delete e.__secretHeaders;

  // Sanitised logs for humans: k6's own lines plus the events (cookies already removed).
  writeFileSync(path.join(runDir, "k6", `${flow.id}.events.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(
    path.join(runDir, "k6", `${flow.id}.log`),
    k6Lines.map((l) => `${l.time ?? ""} ${l.level ?? ""} ${l.msg}`).join("\n") + (output.trim() ? `\n--- k6 output ---\n${output.trim()}\n` : "\n"),
  );

  const end = events.find((e) => e.type === "flow-end");
  const k6Errors = k6Lines.filter((l) => l.level === "error" || l.level === "fatal").map((l) => l.msg).slice(0, 20);
  let status;
  let error;
  if (stopped) {
    status = "stopped";
    error = `stopped by qa-assist stop${end ? "" : ` after ${events.filter((e) => e.type === "step").length} step(s)`}`;
  } else if (timedOut) {
    status = "error";
    error = `k6 timed out after ${Math.round(timeoutMs / 1000)}s`;
  } else if (!end) {
    status = "error";
    error = k6Errors[0] || firstMeaningful(output) || `k6 exited ${code} without running the flow (script error?)`;
  } else {
    status = end.status;
    error = end.error;
    if (mode === "load" && code === 99) {
      status = "failed";
      error = "load thresholds crossed (see k6 summary)";
    }
  }
  const summary = readJsonSafe(path.join(runDir, "k6", `${flow.id}.summary.json`));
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
    k6: { exitCode: code, errors: k6Errors, log: `k6/${flow.id}.log` },
    load: mode === "load" ? loadMetrics(summary) : undefined,
  };
}

function skippedResult(flow, reason, qaDir) {
  return {
    id: flow.id,
    title: flow.title,
    tags: flow.tags,
    spec: flow.spec ? path.relative(qaDir, flow.spec) : null,
    script: path.relative(qaDir, flow.script),
    scriptState: flow.state,
    specSteps: flow.specSteps ?? [],
    status: "skipped",
    error: reason,
    ms: 0,
    events: [],
    artifacts: [],
    k6: null,
  };
}

function loadMetrics(summary) {
  if (!summary?.metrics) return null;
  const pick = (name) => summary.metrics[name] ?? null;
  const out = {};
  for (const [k, label] of [
    ["browser_web_vital_lcp", "LCP"],
    ["browser_web_vital_fcp", "FCP"],
    ["browser_web_vital_cls", "CLS"],
    ["browser_web_vital_inp", "INP"],
    ["browser_web_vital_ttfb", "TTFB"],
    ["iteration_duration", "iteration"],
  ]) {
    const m = pick(k);
    if (m) out[label] = { p75: m["p(75)"], p95: m["p(95)"], avg: m.avg, max: m.max, thresholds: m.thresholds ?? null };
  }
  const checks = pick("checks");
  if (checks) out.checks = { passes: checks.passes, fails: checks.fails, rate: checks.value };
  const it = pick("iterations");
  if (it) out.iterations = it.count;
  const vus = pick("vus_max");
  if (vus) out.vus = vus.value ?? vus.max;
  return out;
}

function firstMeaningful(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /error|exception|cannot|failed/i.test(l));
}

function readJsonSafe(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function durationMs(d) {
  return parseDuration(d) ?? 10 * 60_000;
}

function k6Version() {
  try {
    return execFileSync("k6", ["version"], { encoding: "utf8" }).split("\n")[0].trim();
  } catch {
    return null;
  }
}

function readLatest(reportsDir) {
  const link = path.join(reportsDir, "latest");
  try {
    return path.basename(readlinkSync(link));
  } catch {
    return null;
  }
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
