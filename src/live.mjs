// Live view of a run while it happens, and the commands that use it.
//   <runDir>/live.jsonl   one event per line, appended as the harness prints them (secrets scrubbed)
//   <runDir>/live.md      current state: flow, step, elapsed, last failure, newest screenshot
//   <runDir>/runner.pid   the `qagaze run` process
//   <runDir>/flow.pid     {"pid", "flow"} of the harness process running now (gone between flows)
//   <runDir>/stop.json    written by `qagaze stop`, read by the runner when the harness exits
// `qagaze watch` prints live.md and follows live.jsonl; `qagaze stop` ends the running flow.
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gateTitle, resolveRunDir, stepLabel } from "./report.mjs";
import { c, parseArgs, shortError, shq } from "./util.mjs";

export const LIVE_JSONL = "live.jsonl";
export const LIVE_MD = "live.md";
export const RUNNER_PID = "runner.pid";
export const FLOW_PID = "flow.pid";
export const STOP_FILE = "stop.json";

const sec = (ms) => `${((ms ?? 0) / 1000).toFixed(1)}s`;
const pad = (n) => String(n ?? 0).padStart(2, "0");
const firstLine = (s, n = 240) => shortError(s, n);
function clock(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** "3. Save the form", or "03 open settings" for a step whose name doesn't say its number. */
const label = (s) => stepLabel(s, pad(s.index));

/** One line per finished step: `  ✓ 03 open settings 2.1s` / `  ✗ 05 save 3.0s  <error>`. */
export function stepLine(ev, { color = true, shot = null } = {}) {
  const paint = (f, s) => (color ? f(s) : s);
  const mark = ev.status === "passed" ? paint(c.green, "✓") : ev.status === "failed" ? paint(c.red, "✗") : paint(c.yellow, "–");
  let line = `  ${mark} ${label(ev)} ${paint(c.dim, sec(ev.ms))}`;
  if (ev.status === "skipped") line += `  ${paint(c.dim, `skipped: ${firstLine(ev.error)}`)}`;
  else if (ev.error) line += `  ${paint(c.dim, firstLine(ev.error))}`;
  if (shot) line += `  ${paint(c.dim, shot)}`;
  return line;
}

const FLOW_LABEL = { passed: "passed", failed: "FAILED", skipped: "skipped", error: "ERROR", stopped: "STOPPED" };
export function flowLine(ev, { color = true } = {}) {
  const tone = { passed: c.green, failed: c.red, error: c.red, skipped: c.yellow, stopped: c.yellow }[ev.status] ?? ((s) => s);
  const label = color ? tone(FLOW_LABEL[ev.status] ?? ev.status) : FLOW_LABEL[ev.status] ?? ev.status;
  return `  ${label} ${ev.flow} ${color ? c.dim(`(${sec(ev.ms)})`) : `(${sec(ev.ms)})`}${ev.error ? `  ${color ? c.dim(firstLine(ev.error, 300)) : firstLine(ev.error, 300)}` : ""}`;
}

/**
 * The runner's side: turns QA_EVENTs into live.jsonl lines, stdout step lines and live.md.
 * `print` gets one ready-to-print line per finished step (null to stay quiet). Everything comes in
 * with its secrets redacted already (runFlow, runFlows).
 */
export class LiveLog {
  constructor(runDir, { runId, print = console.log, total = 0 } = {}) {
    this.runDir = runDir;
    this.print = print;
    this.state = { runId, status: "running", startedAt: Date.now(), total, done: [], flow: null, lastFailure: null, newestShot: null };
    writeFileSync(path.join(runDir, LIVE_JSONL), "");
    writeFileSync(path.join(runDir, RUNNER_PID), String(process.pid));
    this.append({ type: "run-start", run: runId, total });
    this.writeMd();
  }

  append(ev) {
    this.write(() => appendFileSync(path.join(this.runDir, LIVE_JSONL), JSON.stringify({ t: Date.now(), ...ev }) + "\n"));
  }

  /** Live progress isn't worth ending the run for: a file that can't be written (a full disk) gets one warning. */
  write(fn) {
    try {
      fn();
    } catch (e) {
      if (!this.warned) console.error(c.yellow(`warning: can't write the live files (${e.message}): the run goes on, \`qagaze watch\` and live.md fall behind`));
      this.warned = true;
    }
  }

  /** The runner is about to run (or skip) this flow. */
  flowBegin(flow, index) {
    this.state.flow = { id: flow.id, title: flow.title, index, startedAt: Date.now(), steps: [], step: null };
    this.append({ type: "flow-run", flow: flow.id, title: flow.title, index, total: this.state.total });
    this.writeMd();
  }

  /** One QA_EVENT from the harness, as soon as it is printed. */
  event(raw) {
    const ev = { ...raw };
    if (ev.type === "step") ev.type = ev.status === "skipped" ? "skip" : "step-end";
    const f = this.state.flow;
    if (ev.type === "step-start" && f) f.step = { index: ev.index, name: ev.name, startedAt: Date.now() };
    if ((ev.type === "step-end" || ev.type === "skip") && f) {
      f.step = null;
      f.steps.push({ index: ev.index, name: ev.name, status: ev.status, ms: ev.ms, error: ev.error });
      if (ev.screenshot) this.state.newestShot = ev.screenshot;
      if (ev.status === "failed") this.state.lastFailure = { flow: ev.flow, index: ev.index, name: ev.name, error: ev.error };
      if (this.print) this.print(stepLine(ev));
    }
    if (ev.type === "snap" && ev.screenshot) this.state.newestShot = ev.screenshot;
    if (ev.type === "flow-end" && ev.status === "failed" && f && !f.steps.some((s) => s.status === "failed"))
      this.state.lastFailure = { flow: ev.flow, error: ev.error };
    this.append(ev);
    this.writeMd();
  }

  /** The runner's verdict for the flow (passed, failed, error, skipped, stopped). */
  flowResult(r) {
    this.state.done.push({ id: r.id, status: r.status, ms: r.ms, error: r.error, steps: this.state.flow?.steps.length ?? 0 });
    if ((r.status === "error" || r.status === "failed") && this.state.lastFailure?.flow !== r.id) this.state.lastFailure = { flow: r.id, error: r.error };
    this.append({ type: "flow-result", flow: r.id, status: r.status, error: r.error, ms: r.ms });
    this.state.flow = null;
    this.writeMd();
  }

  runEnd(gate, status = "finished") {
    this.state.status = status;
    this.state.gate = gate;
    this.append({ type: "run-end", status, gate: gate ? { status: gate.status, passed: gate.passed, failed: gate.failed, skipped: gate.skipped, stopped: gate.stopped } : null });
    this.writeMd();
  }

  /** The runner ends without results (a signal, a crash). No run-end event: `qagaze watch` says "interrupted". */
  interrupted() {
    this.state.status = "interrupted";
    this.writeMd();
  }

  writeMd() {
    const s = this.state;
    const now = Date.now();
    const L = [`# Live: ${s.runId}`, ""];
    const status = s.status === "running" ? "running" : s.gate ? `finished · gate ${s.gate.status.replace("-", " ")}` : s.status;
    L.push(`- Status: **${status}** · elapsed ${clock(now - s.startedAt)} · updated ${new Date(now).toTimeString().slice(0, 8)}`);
    if (s.flow) {
      L.push(`- Flow: ${s.flow.id} (${s.flow.index}/${s.total}) · ${clock(now - s.flow.startedAt)}`);
      const st = s.flow.step;
      const last = s.flow.steps.at(-1);
      if (st) L.push(`- Step: ${label(st)} · running ${clock(now - st.startedAt)}`);
      else if (last) L.push(`- Step: ${label(last)} ${last.status} (waiting for the next step)`);
      else L.push("- Step: none yet");
    }
    if (s.lastFailure) {
      const lf = s.lastFailure;
      L.push(`- Last failure: ${lf.flow}${lf.index ? ` #${lf.index} ${lf.name}` : ""}: ${firstLine(lf.error, 300)}`);
    }
    if (s.newestShot) L.push(`- Newest screenshot: ${path.join(this.runDir, s.newestShot)}`);
    if (s.status === "running") L.push(`- Stop it: \`qagaze stop ${shq(this.runDir)}\``);
    if (s.done.length || s.flow?.steps.length) L.push("", "## Flows");
    for (const d of s.done) L.push(`- ${d.id}: ${d.status} (${sec(d.ms)}, ${d.steps} steps)${d.error ? `: ${firstLine(d.error, 160)}` : ""}`);
    if (s.flow) {
      L.push(`- ${s.flow.id}: ${s.status}`);
      for (const st of s.flow.steps) L.push(`  - ${st.status === "passed" ? "✓" : st.status === "failed" ? "✗" : "–"} ${label(st)} ${sec(st.ms)}${st.error ? `: ${firstLine(st.error, 160)}` : ""}`);
    }
    L.push("");
    const file = path.join(this.runDir, LIVE_MD);
    this.write(() => {
      writeFileSync(file + ".tmp", L.join("\n"));
      renameSync(file + ".tmp", file);
    });
  }
}

/**
 * Follow a growing file: each call returns the complete lines written since the last call.
 * `flush()` also returns a trailing line without a newline (call it once the writer is done).
 */
export function lineTail(file, { from = 0 } = {}) {
  let offset = from;
  let partial = "";
  const read = () => {
    if (!existsSync(file)) return "";
    const size = statSync(file).size;
    if (size <= offset) return "";
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - offset);
      const n = readSync(fd, buf, 0, buf.length, offset);
      offset += n;
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  };
  return {
    poll() {
      const text = partial + read();
      const lines = text.split("\n");
      partial = lines.pop();
      return lines.filter((l) => l.trim());
    },
    flush() {
      const lines = this.poll();
      if (partial.trim()) lines.push(partial);
      partial = "";
      return lines;
    },
  };
}

/** The QA_EVENT payload of one line of the harness's stdout (`QA_EVENT {json}`), or null. */
export function qaEventFromLogLine(line) {
  const s = String(line ?? "").replace(/\r$/, "");
  if (!s.startsWith("QA_EVENT ")) return null;
  try {
    const ev = JSON.parse(s.slice(9));
    return ev && typeof ev === "object" && !Array.isArray(ev) ? ev : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/**
 * When a process started, in the system's own words, or null (it's gone, or there's no way to ask). A pid alone doesn't
 * name a process: the number is used again once it has ended.
 */
export function startOf(pid) {
  try {
    // The 22nd field, in clock ticks since boot. The 2nd is the program's name in (), which can hold spaces.
    return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19];
  } catch {}
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

function readText(p) {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** finished | running (also with results.json there: its files are still being redacted) | interrupted (runner gone without finishing) */
export function runState(runDir) {
  const lines = (readText(path.join(runDir, LIVE_JSONL)) ?? "").split("\n").filter(Boolean);
  if (lines.some((l) => l.includes('"type":"run-end"'))) return "finished";
  if (pidAlive(Number(readText(path.join(runDir, RUNNER_PID))))) return "running";
  return existsSync(path.join(runDir, "results.json")) ? "finished" : "interrupted";
}

/** Signal a whole process group (the harness runs in its own), falling back to the single process. */
export function killTree(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}
export function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM" || pidAlive(pid);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(step);
  }
  return fn();
}

/**
 * End a process group QAGaze started: SIGTERM, then SIGKILL for whatever is left after `graceMs`. It works too when the
 * group's first process is long gone (`server & echo started`). Returns false when SIGKILL was needed.
 */
export async function endGroup(pid, graceMs = 10_000) {
  const signal = (sig) => {
    try {
      process.kill(process.platform === "win32" ? pid : -pid, sig);
      return true;
    } catch {
      return false; // nobody left
    }
  };
  if (!pid || !signal("SIGTERM") || (await waitUntil(() => !signal(0), graceMs))) return true;
  signal("SIGKILL");
  return false;
}

// ---------------------------------------------------------------- watch

export const WATCH_HELP = `qagaze watch [run] [--follow]     (run: a run id, a run dir or \`latest\`, the default)

Print what a run is doing now (<run>/live.md, its first line names the run). With --follow, keep
printing each event as it happens (one line per finished step, with its screenshot path) until the
run ends. \`--follow\` waits for a run that is just starting: 5 s when the latest run is over, 30 s when
there is no run yet.

Exit: 0 the run has finished, 1 it is still running (without --follow) or was interrupted.`;

export async function cmdWatch(argv) {
  const args = parseArgs(argv, { follow: "bool", help: "bool" }, { max: 1 });
  if (args.help) return console.log(WATCH_HELP), 0;
  let runDir;
  // --follow right after starting a run in the background: give the run a moment to create its dir.
  for (const end = Date.now() + (args.follow ? 30_000 : 0); ; await sleep(250)) {
    try {
      runDir = resolveRunDir(args._[0], { marker: LIVE_JSONL });
      break;
    } catch (e) {
      if (Date.now() >= end) throw e;
    }
  }
  // `latest` can still be the run before the one just started: wait a moment for the new one.
  if (args.follow && (args._[0] ?? "latest") === "latest")
    for (const end = Date.now() + 5000; runState(runDir) !== "running" && Date.now() < end; await sleep(250)) runDir = resolveRunDir("latest", { marker: LIVE_JSONL });
  const jsonl = path.join(runDir, LIVE_JSONL);
  const from = existsSync(jsonl) ? statSync(jsonl).size : 0;
  process.stdout.write(readText(path.join(runDir, LIVE_MD)) ?? `(no live.md in ${runDir})\n`);
  let state = runState(runDir);
  if (!args.follow || state !== "running") return finish(state, runDir, !args.follow);

  const tail = lineTail(jsonl, { from });
  console.log(c.dim("--- following; Ctrl-C to stop watching (the run keeps going)"));
  for (;;) {
    state = runState(runDir); // asked before reading, so once the run is over its last events are read too
    for (const line of state === "running" ? tail.poll() : tail.flush()) {
      const out = watchLine(safeJson(line) ?? {}, runDir);
      if (out) console.log(out);
    }
    if (state !== "running") return finish(state, runDir, false);
    await sleep(300);
  }
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function watchLine(ev, runDir) {
  switch (ev.type) {
    case "flow-run":
      return `${c.dim("▶")} ${ev.flow} ${c.dim(`(${ev.index}/${ev.total})`)}`;
    case "step-start":
      return c.dim(`  … ${label(ev)}`);
    case "step-end":
    case "skip":
      return stepLine(ev, { shot: ev.screenshot ? path.join(runDir, ev.screenshot) : null });
    case "snap":
      return c.dim(`    snap ${ev.label}: ${path.join(runDir, ev.screenshot ?? "")}`);
    case "note":
      return c.dim(`    note: ${firstLine(ev.text, 200)}`);
    case "flow-result":
      return flowLine(ev);
    case "run-end":
      return ev.gate ? `${gateTitle(ev.gate)}  ${ev.gate.passed} passed, ${ev.gate.failed} failed, ${ev.gate.skipped} skipped${ev.gate.stopped ? `, ${ev.gate.stopped} stopped` : ""}` : `run ${ev.status}`;
    default:
      return null;
  }
}

function finish(state, runDir, quiet) {
  if (state === "finished") {
    if (!quiet) console.log(c.dim(`run finished: ${path.join(runDir, "summary.md")}`));
    return 0;
  }
  if (state === "running") {
    console.log(c.dim(`still running; follow it with \`qagaze watch ${shq(runDir)} --follow\``));
    return 1;
  }
  console.log(c.yellow(`the runner exited before the run finished (interrupted); no results.json`));
  return 1;
}

// ---------------------------------------------------------------- stop

export const STOP_HELP = `qagaze stop [run] [--all]     (run: a run id, a run dir or \`latest\`, the default)

Stop the flow that is running now: the harness and its browser get SIGINT, then SIGTERM, then SIGKILL.
The flow is recorded as "stopped" (not failed); flows that list it in \`after\` are skipped and
the rest of the run carries on. --all: also skip every flow that hasn't started yet.

Exit: 0 stopped, 1 nothing was running.`;

export async function cmdStop(argv) {
  const args = parseArgs(argv, { all: "bool", help: "bool" }, { max: 1 });
  if (args.help) return console.log(STOP_HELP), 0;
  const runDir = resolveRunDir(args._[0], { marker: LIVE_JSONL });
  const state = runState(runDir);
  if (state !== "running") {
    console.log(`nothing to stop: the run is ${state} (${runDir})`);
    return 1;
  }
  const running = safeJson(readText(path.join(runDir, FLOW_PID)) ?? "");
  if (!running?.pid || !pidAlive(running.pid)) {
    if (!args.all) {
      console.log("no flow is running right now (the runner is between flows); try again, or use --all to end the run");
      return 1;
    }
    writeFileSync(path.join(runDir, STOP_FILE), JSON.stringify({ flow: null, all: true, at: new Date().toISOString() }));
    console.log("stopping the run before its next flow");
    return 0;
  }
  writeFileSync(path.join(runDir, STOP_FILE), JSON.stringify({ flow: running.flow, all: !!args.all, at: new Date().toISOString() }));
  // SIGINT first to the whole group (harness and browser; Playwright closes its browser on SIGINT), then harder.
  killTree(running.pid, "SIGINT");
  if (!(await waitUntil(() => !groupAlive(running.pid), 5000))) {
    killTree(running.pid, "SIGTERM");
    if (!(await waitUntil(() => !groupAlive(running.pid), 5000))) killTree(running.pid, "SIGKILL");
  }
  // Wait for the runner to record the flow, so `watch`/results show it right after we return.
  const jsonl = path.join(runDir, LIVE_JSONL);
  await waitUntil(() => (readText(jsonl) ?? "").split("\n").some((l) => l.includes('"type":"flow-result"') && l.includes(`"flow":${JSON.stringify(running.flow)}`)), 15_000, 200);
  console.log(`stopped ${running.flow}${args.all ? "; the rest of the run is skipped" : ""} (${runDir})`);
  return 0;
}

/** Runner side: was this flow stopped by `qagaze stop`? Consumes a per-flow request. */
export function takeStop(runDir, flowId) {
  const p = path.join(runDir, STOP_FILE);
  const req = safeJson(readText(p) ?? "");
  if (req?.flow !== flowId) return null; // asked for before this flow began (--all): it ran to its end, the next ones don't
  if (!req.all) {
    try {
      unlinkSync(p);
    } catch {}
  }
  return req;
}

/** Runner side: has `stop --all` been asked for? */
export function stopAllRequested(runDir) {
  return !!safeJson(readText(path.join(runDir, STOP_FILE)) ?? "")?.all;
}

export function writeFlowPid(runDir, pid, flow) {
  try {
    writeFileSync(path.join(runDir, FLOW_PID), JSON.stringify({ pid, flow, startedAt: new Date().toISOString() }));
  } catch {} // a full disk: `qagaze stop` can't find this flow, but it runs
}
export function clearFlowPid(runDir) {
  try {
    unlinkSync(path.join(runDir, FLOW_PID));
  } catch {}
}
export function clearRunFiles(runDir) {
  for (const f of [FLOW_PID, STOP_FILE, RUNNER_PID]) {
    try {
      unlinkSync(path.join(runDir, f));
    } catch {}
  }
}
