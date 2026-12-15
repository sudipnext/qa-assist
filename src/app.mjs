// Boot / health-check / stop the app under test, as described in qa.config.json `app`.
import { spawn, execSync } from "node:child_process";
import { openSync, closeSync, writeFileSync } from "node:fs";
import path from "node:path";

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
 * app.cwd, relative to qa-assist/) in the background, logging to <runDir>/app-start.log, and wait.
 * Returns { started: boolean, child?, reused: boolean }.
 */
export async function ensureApp(config, qaDir, runDir, { skipStart = false, log = console.log } = {}) {
  const { baseUrl, healthPath, start, startTimeoutSec } = config.app;
  if (await isUp(baseUrl, healthPath)) {
    log(`app: already up at ${baseUrl}`);
    return { started: false, reused: true };
  }
  if (skipStart || !start) {
    throw Object.assign(new Error(`app is not reachable at ${baseUrl}${healthPath}` + (start ? "" : " and qa.config.json has no app.start")), { code: 3 });
  }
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
      return { started: true, child, reused: false };
    }
    // A start command may exit 0 after launching containers in the background (docker compose up -d).
    if (exited !== null && exited !== 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  stopChild(child);
  throw Object.assign(new Error(`app did not become healthy at ${baseUrl}${healthPath} within ${startTimeoutSec}s (see app-start.log)`), { code: 3 });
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
