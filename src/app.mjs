// Boot / health-check / stop the app under test, as described in qa.config.json `app`.
import { spawn, execSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { endGroup, groupAlive } from "./live.mjs";
import { scrubText } from "./scrub.mjs";
import { c, UsageError } from "./util.mjs";

/**
 * The environment for the app's own commands. Dev servers (Vite with `open: true`, Create React App) open the
 * user's default browser when they start: BROWSER=none stops that, so a QA run never pops up a window. An app
 * that needs one can say so in its command (`BROWSER=firefox npm start`).
 */
const appEnv = () => ({ ...process.env, BROWSER: "none" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `p` under the base URL and its path (https://host/app + /login). A path that already starts with that path, or a full URL, stays. */
export function joinUrl(baseUrl, p = "/") {
  if (/^https?:/i.test(p)) return p;
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, "");
  const at = p.startsWith("/") ? p : `/${p}`;
  const inside = at.startsWith(prefix) && /^([/?#]|$)/.test(at.slice(prefix.length));
  return base.origin + (inside ? at : prefix + at);
}

/** The status `url` answers with, 0 when nothing answers. Certificate errors don't count: the flows' browser ignores them too. */
const statusOf = (url) =>
  new Promise((resolve) => {
    const options = { agent: false, rejectUnauthorized: false, headers: { accept: "text/html,*/*" }, signal: AbortSignal.timeout(3000) };
    const req = (url.startsWith("https:") ? https : http).get(url, options, (res) => {
      res.on("error", () => {}).resume();
      resolve(res.statusCode);
    });
    req.on("error", () => resolve(0));
  });

/**
 * Does the app answer? Every app.healthPath must, below 500: a redirect, a 401 or a 404 is an app that runs.
 * Returns { up: true, warning } or { up: false, url, problem }: the first URL that doesn't answer.
 */
export async function appHealth({ baseUrl, healthPath }) {
  const urls = [healthPath ?? "/"].flat().map((p) => joinUrl(baseUrl, p));
  const statuses = await Promise.all(urls.map(statusOf));
  const down = statuses.findIndex((s) => !s || s >= 500);
  if (down >= 0) return { up: false, url: urls[down], problem: `${urls[down]}${statuses[down] ? ` (it answers ${statuses[down]})` : ""}` };
  const missing = urls[statuses.indexOf(404)];
  return { up: true, warning: missing ? `the app is up, but ${missing} answers 404: right port and healthPath?` : null };
}

/** A wrong app.cwd makes spawn blame /bin/sh, so it's a usage error, said before there's a run dir. */
export function checkAppCwd(config, qaDir) {
  const { start, cwd } = config.app;
  if (start && !existsSync(path.resolve(qaDir, cwd))) throw new UsageError(`app.cwd in qa.config.json doesn't exist: ${cwd} (${path.resolve(qaDir, cwd)})`);
}

/**
 * Make sure the app answers. If it already does, reuse it. Otherwise run `app.start` (from
 * app.cwd, relative to qagaze/) in the background, logging to <runDir>/app-start.log, and wait.
 * Fills in and returns `handle` { started, reused, pids }: it's complete as soon as the command runs, so the caller's
 * stopApp(handle) also works after a failed start and on a signal while the app is still starting. handle.save(pids), when
 * given, is told of every change to the pids (run.lock).
 */
export async function ensureApp(config, qaDir, runDir, { skipStart = false, log = console.log, handle = {} } = {}) {
  const { baseUrl, start } = config.app;
  const health = await appHealth(config.app);
  if (health.up) {
    log(`app: already up at ${baseUrl}`);
    if (health.warning) log(c.yellow(`warning: ${health.warning}`));
    return Object.assign(handle, { started: false, reused: true, pids: [] });
  }
  if (skipStart || !start) {
    const why = config.urlOverride
      ? " (--url): is it running, and can this machine reach it?"
      : start
        ? ""
        : " and qa.config.json has no app.start: start it yourself and pass --url <its URL>, or set app.start";
    throw Object.assign(new Error(`app is not reachable at ${health.problem}${why}`), { code: 3 });
  }
  Object.assign(handle, { started: true, reused: false, pids: [], url: health.url });
  await startApp(config, qaDir, runDir, handle, log);
  return handle;
}

/** Start one of the app's commands in its own process group: a Ctrl-C in the terminal doesn't reach it, and its children can be stopped with it. */
function launch(cmd, config, qaDir, logFile) {
  const fd = logFile ? openSync(logFile, "a") : "ignore";
  const child = spawn(cmd, { cwd: path.resolve(qaDir, config.app.cwd), shell: true, detached: true, stdio: ["ignore", fd, fd], env: appEnv() });
  if (logFile) closeSync(fd);
  child.unref(); // it must never keep this command alive (--keep-app)
  return child;
}

/** Remember which process groups are the app's. One that was up before QAGaze stays up, so run.lock doesn't list it. */
function setPids(handle, pids) {
  handle.pids = pids;
  if (handle.started) handle.save?.(pids);
}

/** Calls `fn` when a launched command is over: with null for exit code 0, else with what happened. */
function onEnd(child, fn) {
  child.on("error", (e) => fn(`couldn't run: ${e.message}`));
  child.on("exit", (code, signal) => fn(code === 0 ? null : signal ? `was ended by ${signal}` : `exited with code ${code}`));
}

/** Wait for a launched command, at most `sec` seconds. Returns null when it went well, else what happened. */
const finished = (child, sec) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(`was still running after ${sec}s`);
      endGroup(child.pid);
    }, sec * 1000);
    onEnd(child, (why) => {
      clearTimeout(timer);
      resolve(why);
    });
  });

/** While a signal handler stops the app (stopApp), a start or restart under way must not go on: it waits here for the exit. */
const holdIfStopping = (handle) => handle.stopping && new Promise(() => {});

/** Poll until the app answers, the time is over or `gone()`. Returns the last appHealth(). */
async function waitUp(config, handle, until, gone = () => false) {
  for (;;) {
    const health = await appHealth(config.app);
    await holdIfStopping(handle);
    if (health.up || gone() || Date.now() > until) return health;
    await sleep(1000);
  }
}

const seconds = (since) => `${Math.round((Date.now() - since) / 1000)}s`;

/** Run `app.start` in the background (log: <runDir>/app-start.log) and wait for healthPath. */
async function startApp(config, qaDir, runDir, handle, log) {
  const { start, startTimeoutSec } = config.app;
  const logFile = path.join(runDir, "app-start.log");
  await holdIfStopping(handle);
  log(`app: starting \`${start}\` in ${path.resolve(qaDir, config.app.cwd)}`);
  const began = Date.now();
  const child = launch(start, config, qaDir, logFile);
  setPids(handle, [...handle.pids, child.pid]);
  // A start command may exit 0 after launching containers in the background (docker compose up -d).
  let died = null;
  onEnd(child, (why) => (died = why));
  const health = await waitUp(config, handle, began + startTimeoutSec * 1000, () => died);
  if (!health.up) {
    const why = died ? `app.start ${died} after ${seconds(began)}, before ${health.url} answered` : `app did not become healthy at ${health.problem} within ${startTimeoutSec}s`;
    throw Object.assign(new Error(`${why} (see app-start.log)`), { code: 3, logTail: lastLines(logFile) });
  }
  log(`app: up after ${seconds(began)}`);
  if (health.warning) log(c.yellow(`warning: ${health.warning}`));
}

/** A failed start or restart for the terminal: what went wrong, then how app-start.log ends (it can hold secrets). */
export const failureText = (e, secrets) => scrubText(`${c.red(e.message)}${e.logTail ? `\napp-start.log ends with:\n${e.logTail}` : ""}`, secrets).text;

const lastLines = (file, n = 5) => readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).slice(-n).map((l) => `  ${l.slice(0, 300)}`).join("\n");

/**
 * How `restart: before` restarts the app: `app.restart` when set, else `app.stop` then
 * `app.start`. Throws a usage error when neither is configured.
 */
export function restartPlan(config, flowId = "?") {
  const { restart, stop, start } = config.app;
  if (restart) return { how: "app.restart", commands: [restart] };
  if (stop && start) return { how: "app.stop + app.start", commands: [stop, start] };
  throw new UsageError(
    `flow ${flowId} has \`restart: before\`, but qa.config.json has no app.restart` +
      (start || stop ? ` and no app.${stop ? "start" : "stop"}` : " and no app.stop + app.start") +
      ` (e.g. "restart": "docker compose restart web")`,
  );
}

/**
 * Restart the app (see restartPlan) and wait for healthPath within startTimeoutSec. Returns how long it
 * took; throws with code 3 when the app doesn't come back. An app that was already up before qagaze
 * (handle.started false) is left running at the end, as it was found.
 */
export async function restartApp(config, qaDir, runDir, handle, { flowId, log = console.log } = {}) {
  const plan = restartPlan(config, flowId);
  const { startTimeoutSec } = config.app;
  const started = Date.now();
  const fail = (why, logTail) => Object.assign(new Error(`restart before ${flowId}: ${why} (see app-start.log)`), { code: 3, logTail });
  const logFile = path.join(runDir, "app-start.log");
  appendFileSync(logFile, `\n--- restart before ${flowId} (${plan.how}) ---\n`);
  // Only the command itself is waited for, not what it leaves in the background (`npm start &`): the health check decides.
  const runCmd = async (cmd) => {
    log(`app: running \`${cmd}\``);
    const child = launch(cmd, config, qaDir, logFile);
    setPids(handle, [...handle.pids, child.pid]);
    const why = await finished(child, startTimeoutSec);
    await holdIfStopping(handle);
    if (why) throw fail(`\`${cmd}\` ${why}`, lastLines(logFile));
  };
  if (plan.how === "app.restart") {
    await runCmd(config.app.restart);
    const health = await waitUp(config, handle, started + startTimeoutSec * 1000);
    if (!health.up) throw fail(`app did not become healthy at ${health.problem} within ${startTimeoutSec}s`, lastLines(logFile));
  } else {
    await runCmd(config.app.stop);
    await Promise.all(handle.pids.map((pid) => endGroup(pid)));
    setPids(handle, []);
    const downBy = Date.now() + 30_000;
    while ((await appHealth(config.app)).up) {
      if (Date.now() > downBy) throw fail(`app still answers at ${config.app.baseUrl} 30s after app.stop`);
      await sleep(500);
    }
    await startApp(config, qaDir, runDir, handle, log);
  }
  return { ms: Date.now() - started, how: plan.how };
}

/**
 * Stop the app if QAGaze started it: app.stop, then the process groups of the commands it launched. A second call
 * (a signal while the run is ending) waits for the same stop.
 */
export async function stopApp(config, qaDir, handle, log = console.log) {
  if (handle?.started) await (handle.stopping ??= stop(config, qaDir, handle, log));
}

async function stop(config, qaDir, handle, log) {
  if (config.app.stop) {
    const why = await finished(launch(config.app.stop, config, qaDir), 120);
    log(why ? `app: app.stop failed: it ${why}` : "app: stopped (app.stop)");
  }
  const clean = await Promise.all(handle.pids.map((pid) => endGroup(pid)));
  if (clean.includes(false)) log("app: it was still running 10s after SIGTERM, so it was killed");
  // Something QAGaze can't reach: containers without an app.stop, a server that left its process group.
  const downBy = Date.now() + 5000;
  while ((await appHealth({ ...config.app, healthPath: handle.url })).up) {
    if (Date.now() > downBy) return log(c.yellow(`warning: the app still answers at ${handle.url} after stopping it, and the next run would test that same process: stop it yourself, and check app.stop in qa.config.json`));
    await sleep(250);
  }
}

/** --keep-app: what was left running, and how to end it. Later runs only use it: an app that was up before them isn't theirs. */
export function keptLine(config, handle) {
  const pids = handle.pids.filter(groupAlive);
  const how = [config.app.stop, pids.length && `kill -- ${pids.map((pid) => `-${pid}`).join(" ")}`].filter(Boolean);
  return `app: left running at ${config.app.baseUrl} (--keep-app)${how.length ? `; stop it with \`${how.join("; ")}\`` : ""}`;
}

/** The end of a run: save the app's logs while it's still there, then stop it (unless it's to be kept), whatever happens to the logs. */
export async function endApp(config, qaDir, runDir, handle, { keep = false } = {}) {
  try {
    captureLogs(config, qaDir, runDir);
  } finally {
    if (!keep) await stopApp(config, qaDir, handle);
    else if (handle.started) console.log(keptLine(config, handle));
  }
}

/** Save the app's logs (app.logs command output) into the run dir. */
function captureLogs(config, qaDir, runDir) {
  if (!config.app.logs) return false;
  try {
    const out = execSync(config.app.logs, { cwd: path.resolve(qaDir, config.app.cwd), encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: appEnv() });
    writeFileSync(path.join(runDir, "app.log"), out);
    return true;
  } catch (e) {
    writeFileSync(path.join(runDir, "app.log"), `app.logs command failed: ${e.message}\n${e.stdout ?? ""}`);
    return false;
  }
}
