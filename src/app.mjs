// Boot / health-check / stop the app under test, as described in qa.config.json `app`.
import { spawn, execSync } from "node:child_process";
import { appendFileSync, openSync, closeSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UsageError } from "./util.mjs";

export async function isUp(baseUrl, healthPath = "/") {
  const url = new URL(healthPath, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: "manual" });
    return res.status < 500;
  } catch {
    return false;
  }
}

/**
 * Make sure the app answers. If it already does, reuse it. Otherwise run `app.start` (from
 * app.cwd, relative to qagaze/) in the background, logging to <runDir>/app-start.log, and wait.
 * Returns { started: boolean, child?, reused: boolean }.
 */
export async function ensureApp(config, qaDir, runDir, { skipStart = false, log = console.log } = {}) {
  const { baseUrl, healthPath, start, startTimeoutSec } = config.app;
  if (await isUp(baseUrl, healthPath)) {
    log(`app: already up at ${baseUrl}`);
    return { started: false, reused: true };
  }
  if (skipStart || !start) {
    const why = config.urlOverride
      ? " (--url): is it running, and can this machine reach it?"
      : start
        ? ""
        : " and qa.config.json has no app.start: start it yourself and pass --url <its URL>, or set app.start";
    throw Object.assign(new Error(`app is not reachable at ${baseUrl}${healthPath}${why}`), { code: 3 });
  }
  const child = await startApp(config, qaDir, runDir, log);
  return { started: true, child, reused: false };
}

/** Run `app.start` in the background (log: <runDir>/app-start.log) and wait for healthPath. */
async function startApp(config, qaDir, runDir, log) {
  const { baseUrl, healthPath, start, startTimeoutSec } = config.app;
  const cwd = path.resolve(qaDir, config.app.cwd);
  const logFile = path.join(runDir, "app-start.log");
  const fd = openSync(logFile, "a");
  log(`app: starting \`${start}\` in ${cwd}`);
  const child = spawn(start, { cwd, shell: true, detached: true, stdio: ["ignore", fd, fd], env: process.env });
  closeSync(fd);
  let exited = null;
  child.on("exit", (code) => (exited = code));
  const deadline = Date.now() + startTimeoutSec * 1000;
  while (Date.now() < deadline) {
    if (await isUp(baseUrl, healthPath)) {
      log(`app: up after ${Math.round((startTimeoutSec * 1000 - (deadline - Date.now())) / 1000)}s`);
      return child;
    }
    // A start command may exit 0 after launching containers in the background (docker compose up -d).
    if (exited !== null && exited !== 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  stopChild(child);
  throw Object.assign(new Error(`app did not become healthy at ${baseUrl}${healthPath} within ${startTimeoutSec}s (see app-start.log)`), { code: 3 });
}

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
 * Restart the app (see restartPlan) and wait for healthPath within startTimeoutSec. Returns the new
 * app handle and how long it took; throws with code 3 when the app doesn't come back.
 */
export async function restartApp(config, qaDir, runDir, handle, { flowId, log = console.log } = {}) {
  const plan = restartPlan(config, flowId);
  const { baseUrl, healthPath, startTimeoutSec } = config.app;
  const cwd = path.resolve(qaDir, config.app.cwd);
  const started = Date.now();
  const fail = (why) => Object.assign(new Error(`restart before ${flowId}: ${why} (see app-start.log)`), { code: 3 });
  const logFile = path.join(runDir, "app-start.log");
  appendFileSync(logFile, `\n--- restart before ${flowId} (${plan.how}) ---\n`);
  const runCmd = (cmd) => {
    log(`app: running \`${cmd}\``);
    try {
      appendFileSync(logFile, execSync(cmd, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: startTimeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 }));
    } catch (e) {
      appendFileSync(logFile, `${e.stdout ?? ""}${e.stderr ?? ""}`);
      throw fail(`\`${cmd}\` failed: ${e.message.split("\n")[0]}`);
    }
  };
  let next = handle;
  if (plan.how === "app.restart") {
    runCmd(config.app.restart);
  } else {
    runCmd(config.app.stop);
    stopChild(handle?.child);
    const downBy = Date.now() + 30_000;
    while (Date.now() < downBy && (await isUp(baseUrl, healthPath))) await new Promise((r) => setTimeout(r, 500));
    if (await isUp(baseUrl, healthPath)) throw fail(`app still answers at ${baseUrl}${healthPath} 30s after app.stop`);
    const child = await startApp(config, qaDir, runDir, log);
    // An app that was already running before qagaze is left running at the end, as it was found.
    if (!handle?.started) child.unref();
    next = { ...handle, child, started: !!handle?.started };
  }
  const deadline = started + startTimeoutSec * 1000;
  while (!(await isUp(baseUrl, healthPath))) {
    if (Date.now() > deadline) throw fail(`app did not become healthy at ${baseUrl}${healthPath} within ${startTimeoutSec}s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { handle: next, ms: Date.now() - started, how: plan.how };
}

export function stopApp(config, qaDir, handle, log = console.log) {
  if (!handle?.started) return;
  if (config.app.stop) {
    try {
      execSync(config.app.stop, { cwd: path.resolve(qaDir, config.app.cwd), stdio: "ignore", timeout: 120_000 });
      log("app: stopped (app.stop)");
    } catch (e) {
      log(`app: app.stop failed: ${e.message}`);
    }
  }
  stopChild(handle.child);
}

function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM"); // the whole process group (npm run dev spawns children)
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
}

/** Save the app's logs (app.logs command output) into the run dir. */
export function captureLogs(config, qaDir, runDir) {
  if (!config.app.logs) return false;
  try {
    const out = execSync(config.app.logs, { cwd: path.resolve(qaDir, config.app.cwd), encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    writeFileSync(path.join(runDir, "app.log"), out);
    return true;
  } catch (e) {
    writeFileSync(path.join(runDir, "app.log"), `app.logs command failed: ${e.message}\n${e.stdout ?? ""}`);
    return false;
  }
}
