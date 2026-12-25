// `qagaze dashboard`: a local page where the user follows QA and steers it while the agent works.
//
//   reads    the plan (`qagaze plan`), the runs in reports/runs (live.jsonl while one runs, then
//            results.json and judgments.json), the decisions and the bug ledger's triage
//   writes   only through the CLI's own commands (decide, triage, flows --enable/--disable, stop,
//            report) plus `mode` in qa.config.json, so a click is exactly what the command would do
//   inbox    every action, and every message to the agent, is appended to reports/inbox.jsonl; the
//            agent reads what's new with `qagaze inbox` (AGENTS.md: at the start of each turn and
//            between phases) and acts on the messages
//
// Safety: it listens on 127.0.0.1 only, checks the Host header (no DNS rebinding), and every request
// needs the cookie set by the link it prints (SameSite=Strict, so other sites can't post). Files from a
// run (pages and downloads of the tested app among them) are served sandboxed: they can't run scripts
// here or reach the API.
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { BRAND_COLOR_DARK, FAVICON, markSvg } from "./brand.mjs";
import { describeMatch, loadDecisions, ruleFindings } from "./decisions.mjs";
import { inLedger, ledgerId, ledgerSkipReason, loadBugs } from "./knowledge.mjs";
import { LIVE_JSONL, pidAlive, runState } from "./live.mjs";
import { MODE_TEXT, MODES } from "./modes.mjs";
import { FLOW_ID_RE } from "./flows.mjs";
import { buildPlan } from "./plan.mjs";
import { applyTriage, envLine, NOTHING_RAN, nothingRan, REPORT_SCRIPT, validateJudgments } from "./report.mjs";
import { PRIORITY_TEXT, triageOf } from "./triage.mjs";
import { c, findQaDir, git, loadConfig, newestRuns, parseArgs, PKG, PKG_ROOT, readJson, readText, UsageError, writeFileSafe } from "./util.mjs";

const BIN = path.join(PKG_ROOT, "bin", "qagaze.mjs");
const PAGE = path.join(PKG_ROOT, "src", "dashboard.html");
const STATE_FILE = "dashboard.json";
export const INBOX = "inbox.jsonl";
const INBOX_READ = "inbox.read";
/** A run id or flow id as it may appear in a URL or an action: one path segment, no leading dot or dash. */
const ID_RE = /^\w[\w.-]*$/;

export const DASHBOARD_HELP = `qagaze dashboard [--port <n>] [--stop]

A local page to follow QA and steer it: the plan (switch flows on and off, change the mode, approve
it), live progress of a run with each screenshot as it's taken, the findings with their analysis and
evidence, and on each finding: set its priority or severity, or mark it a false positive, intended or
not worth fixing. A message box sends the agent requests ("run QA", "re-check F2").

Every action runs the same command the CLI has (decide, triage, flows --disable, stop) and is logged
to qagaze/reports/inbox.jsonl; the agent picks it up with \`qagaze inbox\`.

It listens on 127.0.0.1 only and prints a link with a key in it; open that link (it sets a cookie, and
the key changes every time the dashboard starts). One per repo: running it again prints the link of the
one that's running. Ctrl-C or --stop ends it; so does a minute on a branch without qagaze/.

  --port <n>   default 4477 (the next free one if taken)
  --stop       stop the dashboard of this repo`;

export const INBOX_HELP = `qagaze inbox [--all] [--peek] [--json]

What the user did or asked in the dashboard since you last looked: marked a finding a false positive,
took that back, set a priority or severity, switched a flow off, changed the mode, approved the plan,
stopped a run, or sent you a message. Actions are already applied (they ran the CLI's own commands); messages are
requests for you to act on. Reading marks them read.

  --all    everything, not only what's new
  --peek   don't mark them read
  --json   machine-readable`;

// ------------------------------------------------------------------ inbox

/** qagaze/reports, created when missing (a repo that never ran anything has none). */
function reportsDir(qaDir) {
  const d = path.join(qaDir, "reports");
  mkdirSync(d, { recursive: true });
  return d;
}

export function inboxAppend(qaDir, entry) {
  const p = path.join(reportsDir(qaDir), INBOX);
  // inbox.jsonl was deleted: its read counter would hide the new entries.
  if (!existsSync(p)) rmSync(path.join(reportsDir(qaDir), INBOX_READ), { force: true });
  appendFileSync(p, JSON.stringify({ t: new Date().toISOString(), by: "dashboard", ...entry }) + "\n");
}

function inboxRead(qaDir) {
  const p = path.join(qaDir, "reports", INBOX);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l, i) => {
    try {
      return { n: i + 1, ...JSON.parse(l) };
    } catch {
      return { n: i + 1, type: "unreadable", text: l };
    }
  });
}

/** The inbox and how many of its entries the agent has read (0 again when inbox.jsonl was deleted since). */
function inboxState(qaDir) {
  const all = inboxRead(qaDir);
  const p = path.join(qaDir, "reports", INBOX_READ);
  const seen = Number(existsSync(p) ? readFileSync(p, "utf8") : 0) || 0;
  return { all, seen: seen > all.length ? 0 : seen };
}

/** What happened, in words. */
export function inboxText(e) {
  const error = String(e.output ?? "").split("\n").find((l) => l.trim()) ?? "error";
  const what = {
    message: () => `Message: ${e.text}`,
    approve: () => `Approved the plan${e.mode ? ` (mode ${e.mode}${e.flows ? `; ${e.flows.length ? e.flows.join(", ") : "no flows"}` : ""})` : ""}${e.text ? `: ${e.text}` : ""}`,
    undecide: () => (e.rule ? `Removed the rule ${e.decision} (${e.rule}): every finding it covered counts again` : `Took back the decision ${e.decision}${e.title ? ` ("${e.title}")` : ""}: the finding counts again`),
    decide: () => `Marked ${e.run}:${e.finding} ${e.kind}${e.title ? ` ("${e.title}")` : ""}: ${e.reason}`,
    triage: () => `Triaged ${e.run}:${e.finding}${e.title ? ` ("${e.title}")` : ""}: ${[e.priority && `priority ${e.priority}`, e.severity && `severity ${e.severity}`, e.note].filter(Boolean).join(" · ")}`,
    flow: () => `${e.enabled ? "Switched on" : "Switched off"} flow ${e.id}${e.reason ? `: ${e.reason}` : ""}`,
    mode: () => `Changed the mode to ${e.mode}`,
    stop: () => `Stopped run ${e.run}`,
  }[e.type];
  const text = what ? what() : e.text ?? JSON.stringify(e);
  return e.ok === false ? `Failed: ${text} (${error.replace(/^qagaze: /, "")})` : text;
}

/** One line for the agent: the local time and what happened. */
export function inboxLine(e) {
  const d = new Date(e.t);
  const when = Number.isNaN(d.getTime()) ? "--:--" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${when} ${inboxText(e)}`;
}

export function cmdInbox(argv) {
  const args = parseArgs(argv, { all: "bool", peek: "bool", json: "bool", help: "bool" });
  if (args.help) return console.log(INBOX_HELP), 0;
  const qaDir = findQaDir();
  const { all, seen } = inboxState(qaDir);
  const items = args.all ? all : all.filter((e) => e.n > seen);
  if (!args.peek && all.length) writeFileSync(path.join(reportsDir(qaDir), INBOX_READ), String(all.length));
  if (args.json) return console.log(JSON.stringify(items, null, 2)), 0;
  if (!items.length) return console.log(args.all ? "inbox is empty" : "nothing new in the inbox"), 0;
  const messages = items.filter((e) => e.type === "message" || e.type === "approve");
  for (const e of items) console.log(`${messages.includes(e) ? c.bold("→") : c.dim("·")} ${inboxLine(e)}`);
  const failed = items.filter((e) => e.ok === false && !messages.includes(e)).length;
  console.log(c.dim(`\n${items.length - messages.length - failed} action(s) already applied${failed ? ` · ${failed} failed (nothing was changed)` : ""}${messages.length ? ` · ${messages.length} message(s) for you to act on` : ""}`));
  return 0;
}

// ------------------------------------------------------------------ data

const runsDir = (qaDir) => path.join(qaDir, "reports", "runs");

/** readJson, parsed again only when the file changed: the page asks every few seconds. */
const jsonCache = new Map();
function cachedJson(p) {
  let s;
  try {
    s = statSync(p);
  } catch {
    jsonCache.delete(p);
    return null;
  }
  const hit = jsonCache.get(p);
  if (hit && hit.mtimeMs === s.mtimeMs && hit.size === s.size) return hit.value;
  const value = readJson(p);
  jsonCache.set(p, { mtimeMs: s.mtimeMs, size: s.size, value });
  return value;
}

function listRuns(qaDir, limit = 20) {
  const dir = runsDir(qaDir);
  return newestRuns(dir, [LIVE_JSONL, "results.json"])
    .filter(({ id }) => ID_RE.test(id))
    .slice(0, limit)
    .map(({ id, at }) => {
      const d = path.join(dir, id);
      const r = cachedJson(path.join(d, "results.json"));
      const j = cachedJson(path.join(d, "judgments.json"));
      return {
        id,
        kind: r?.run?.kind ?? null, // unknown until results.json is written
        state: runState(d),
        startedAt: r?.run?.startedAt ?? new Date(at).toISOString(),
        gate: r?.gate ? { status: r.gate.status, passed: r.gate.passed, total: r.gate.total } : null,
        verdict: j?.verdict ?? null,
        findings: Array.isArray(j?.findings) ? j.findings.filter((f) => !f?.suppressed).length : null,
        mode: r?.run?.mode ?? null,
        env: envLine(r?.run),
      };
    });
}

/** The live state of a run from live.jsonl: flows, their steps, the current step, the newest shot. */
export function liveState(runDir) {
  const p = path.join(runDir, LIVE_JSONL);
  const s = { total: 0, flows: [], current: null, newestShot: null, ended: false, gate: null };
  if (!existsSync(p)) return s;
  const flow = (id) => s.flows.find((f) => f.id === id);
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "run-start") s.total = e.total ?? 0;
    else if (e.type === "flow-run") s.flows.push({ id: e.flow, title: e.title, index: e.index, status: "running", steps: [] });
    else if (e.type === "step-start") s.current = { flow: e.flow, index: e.index, name: e.name, since: e.t };
    else if (e.type === "step-end" || e.type === "skip") {
      flow(e.flow)?.steps.push({ index: e.index, name: e.name, status: e.status, ms: e.ms, error: e.error ?? null, screenshot: e.screenshot ?? null, url: e.url ?? null });
      if (e.screenshot) s.newestShot = e.screenshot;
      s.current = null;
    } else if (e.type === "snap" && e.screenshot) s.newestShot = e.screenshot;
    else if (e.type === "flow-result") {
      const f = flow(e.flow);
      if (f) Object.assign(f, { status: e.status, error: e.error ?? null, ms: e.ms });
    } else if (e.type === "run-end") {
      s.ended = true;
      s.gate = e.gate;
    }
  }
  return s;
}

const ruleOf = (d) => (d?.meta.match?.fingerprint ? null : describeMatch(d?.meta.match) || null);

function runDetail(qaDir, id) {
  const runDir = path.join(runsDir(qaDir), id);
  if (!ID_RE.test(id) || !existsSync(runDir)) throw new UsageError(`no run ${id}`);
  const results = cachedJson(path.join(runDir, "results.json"));
  const judgments = cachedJson(path.join(runDir, "judgments.json"));
  const out = { id, state: runState(runDir), live: liveState(runDir), run: results?.run ?? null, gate: results?.gate ?? null, notRun: results?.notRun ?? [], report: existsSync(path.join(runDir, "report.html")) ? `/runs/${id}/report.html` : null };
  if (results) out.flows = results.flows.map((f) => ({ id: f.id, title: f.title, status: f.status, error: f.error ?? null, ms: f.ms, steps: f.steps.map((s) => ({ index: s.index, name: s.name, status: s.status, ms: s.ms, error: s.error ?? null, screenshot: s.screenshot ?? null })) }));
  if (results && nothingRan(results)) out.nothingRan = NOTHING_RAN;
  // A draft (`qagaze report --draft`) has no verdict yet: the agent is still filling it in.
  if (results && judgments && judgments.verdict !== "" && Array.isArray(judgments.findings)) {
    const bugs = loadBugs(qaDir, { archived: true });
    const ruled = ruleFindings(loadDecisions(qaDir), judgments.findings, results, bugs);
    const triage = triageOf(qaDir, judgments.findings, results);
    const view = applyTriage(judgments, triage);
    const notKept = ledgerSkipReason(results.run);
    // The same check `qagaze report` makes: a verdict a person's triage overtook, or broken judgments.
    out.problems = validateJudgments(judgments, results, runDir, {
      suppressed: new Set(ruled.flatMap((r, i) => (r?.suppressed ? [i] : []))),
      severities: new Map(triage.flatMap((t, i) => (t?.userSeverity ? [[i, t.userSeverity]] : []))),
    });
    // `rule`: what it matches, when it isn't about one bug: taking it back concerns every finding it covers.
    const decision = (d) => ({ id: d.id, kind: d.meta.kind, reason: d.meta.reason ?? "", file: d.rel, rule: ruleOf(d) });
    out.verdict = judgments.verdict;
    out.summary = judgments.summary;
    // Broken judgments are in `problems`; the page still has to draw the rest. Findings keep their position: it's their ref.
    out.checklist = (Array.isArray(judgments.checklist) ? judgments.checklist : []).filter((x) => x && typeof x === "object");
    out.findings = view.findings.map((x) => (x && typeof x === "object" ? x : {})).map((f, i) => ({
      ...f,
      evidence: (Array.isArray(f.evidence) ? f.evidence : [f.evidence]).filter((e) => typeof e === "string"),
      ref: f.id ?? String(i + 1),
      fingerprint: (() => {
        try {
          return ledgerId(judgments.findings[i], results, bugs);
        } catch {
          return null;
        }
      })(),
      ledger: triage[i]?.status ?? null,
      // Priority and severity are kept on the ledger's bug files: a bug this run can't file has to be there already.
      triageable: inLedger(judgments.findings[i]) && (!notKept || !!triage[i]),
      notKept: inLedger(judgments.findings[i]) ? notKept : null,
      accepted: ruled[i]?.suppressed ? decision(ruled[i].decision) : null,
      decisionShown: ruled[i] && !ruled[i].suppressed ? decision(ruled[i].decision) : null,
    }));
  }
  return out;
}

/**
 * The plan, at most 5 s old. It asks the app whether it's up, which can take seconds when the app hangs:
 * once there's a plan for these settings the page gets that one while a fresh one is made.
 */
function planCache(qaDir) {
  let cached = { at: 0, key: "", plan: null };
  let making = null;
  const make = (key) =>
    (making ??= buildPlan(qaDir)
      .catch((e) => ({ error: e.message }))
      .then((plan) => {
        cached = { at: Date.now(), key, plan };
        making = null;
        return plan;
      }));
  return {
    async get(config) {
      const key = JSON.stringify([config.mode, config.disabled, config.app.baseUrl]);
      if (cached.key !== key) {
        await making; // one made for the old settings
        return make(key);
      }
      if (Date.now() - cached.at > 5000) make(key);
      return cached.plan;
    },
    clear: () => (cached.key = ""),
  };
}

async function state(qaDir, plans) {
  const repoDir = path.dirname(qaDir);
  const config = loadConfig(qaDir);
  const plan = await plans.get(config);
  const { all: inbox, seen } = inboxState(qaDir);
  return {
    repo: path.basename(repoDir),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir),
    version: PKG.version,
    mode: config.mode,
    modes: MODES.map((m) => ({ id: m, text: MODE_TEXT[m] })),
    priorities: Object.entries(PRIORITY_TEXT).map(([id, text]) => ({ id, text })),
    baseUrl: config.app.baseUrl,
    disabled: config.disabled,
    plan,
    runs: listRuns(qaDir),
    approved: inbox.filter((e) => e.type === "approve").map((e) => ({ ...e, unread: e.n > seen })).at(-1) ?? null,
    inbox: { items: inbox.slice(-25).reverse().map((e) => ({ ...e, text: inboxText(e), unread: e.n > seen })), unread: inbox.filter((e) => e.n > seen).length },
  };
}

// ------------------------------------------------------------------ actions

/** Run a CLI command without blocking the page's own requests (`stop` can take a while). */
function cli(repoDir, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: repoDir, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    let output = "";
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d) => (output += d));
    child.on("error", (e) => resolve({ ok: false, output: e.message }));
    child.on("close", (code) => resolve({ ok: code === 0, output: output.trim() || (code === 0 ? "" : `qagaze ${args[0]} exited ${code ?? "on a timeout"}`) }));
  });
}

/** Two clicks never write the same files at once: actions run one after the other (except `stop`, which can't wait). */
let last = Promise.resolve();
function inTurn(fn) {
  const next = last.then(fn);
  last = next.catch(() => {});
  return next;
}

const str = (v, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function act(qaDir, body, plans) {
  const repoDir = path.dirname(qaDir);
  const t = body?.type;
  const runOk = (id) => typeof id === "string" && ID_RE.test(id) && existsSync(path.join(runsDir(qaDir), id));
  const report = (id) => cli(repoDir, ["report", path.join(runsDir(qaDir), id)]);
  /** After a ruling: rebuild that run's report, and say so when it couldn't (the ruling itself is saved). */
  const rebuild = async (id) => {
    const r = await report(id);
    res.output += `\n${r.output}`;
    if (!r.ok) res.note = `saved, but this run's report needs a fix: ${r.output.split("\n").find((l) => /error/i.test(l)) ?? r.output.split("\n")[0]}`;
  };
  let entry;
  let res;
  if (t === "message") {
    const text = str(body.text);
    if (!text) throw new UsageError("an empty message");
    entry = { type: "message", text };
    res = { ok: true, output: "sent to the agent's inbox" };
  } else if (t === "approve") {
    const config = loadConfig(qaDir);
    const plan = await plans.get(config);
    entry = { type: "approve", mode: config.mode, flows: plan.run?.map((f) => f.id), text: str(body.text) || undefined };
    res = { ok: true, output: "plan approved" };
  } else if (t === "decide") {
    const kind = str(body.kind);
    const reason = str(body.reason);
    if (!runOk(body.run) || !str(body.finding)) throw new UsageError("which finding?");
    if (!["false-positive", "intended", "ignore", "accept-until"].includes(kind)) throw new UsageError(`kind: ${kind}`);
    if (!reason) throw new UsageError("say why (a few words)");
    const args = ["decide", `${body.run}:${str(body.finding)}`, "--kind", kind, "--reason", reason];
    if (kind === "accept-until") args.push("--expires", str(body.expires));
    res = await cli(repoDir, args);
    if (res.ok) await rebuild(body.run);
    entry = { type: "decide", run: body.run, finding: str(body.finding), title: str(body.title, 120), kind, reason, expires: kind === "accept-until" ? str(body.expires) : undefined };
  } else if (t === "undecide") {
    const decision = str(body.decision, 200);
    if (!runOk(body.run) || !decision) throw new UsageError("which decision?");
    const rule = ruleOf(loadDecisions(qaDir).find((d) => d.id === decision));
    res = await cli(repoDir, ["decisions", "--remove", decision]);
    if (res.ok) await rebuild(body.run);
    entry = { type: "undecide", run: body.run, decision, rule: rule ?? undefined, title: str(body.title, 120) };
  } else if (t === "triage") {
    if (!runOk(body.run) || !str(body.finding)) throw new UsageError("which finding?");
    const args = ["triage", `${body.run}:${str(body.finding)}`];
    if (body.priority !== undefined) args.push("--priority", str(body.priority) || "none");
    if (body.severity !== undefined) args.push("--severity", str(body.severity) || "none");
    if (str(body.note)) args.push("--note", str(body.note));
    // A run judged but never reported isn't in the bug ledger yet, and that's where triage is kept.
    const first = existsSync(path.join(runsDir(qaDir), body.run, "ledger.json")) ? null : await report(body.run);
    res = first && !first.ok ? first : await cli(repoDir, args);
    if (res.ok) await rebuild(body.run);
    entry = { type: "triage", run: body.run, finding: str(body.finding), title: str(body.title, 120), priority: body.priority === undefined ? undefined : str(body.priority) || "none", severity: body.severity === undefined ? undefined : str(body.severity) || "none", note: str(body.note) || undefined };
  } else if (t === "flow") {
    const id = str(body.id);
    if (!FLOW_ID_RE.test(id)) throw new UsageError("which flow?");
    res = await cli(repoDir, body.enabled ? ["flows", "--enable", id] : ["flows", "--disable", id, ...(str(body.reason) ? ["--reason", str(body.reason)] : [])]);
    entry = { type: "flow", id, enabled: !!body.enabled, reason: str(body.reason) || undefined };
  } else if (t === "mode") {
    const mode = str(body.mode);
    if (!MODES.includes(mode)) throw new UsageError(`mode: one of ${MODES.join(", ")}`);
    const cfgPath = path.join(qaDir, "qa.config.json");
    const cfg = JSON.parse(readText(cfgPath));
    cfg.mode = mode;
    writeFileSafe(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    res = { ok: true, output: `mode ${mode}: ${MODE_TEXT[mode]}` };
    entry = { type: "mode", mode };
  } else if (t === "stop") {
    if (!runOk(body.run)) throw new UsageError("which run?");
    res = await cli(repoDir, ["stop", path.join(runsDir(qaDir), body.run)]);
    entry = { type: "stop", run: body.run };
  } else throw new UsageError(`unknown action ${t}`);
  inboxAppend(qaDir, { ...entry, ok: res.ok, ...(res.ok ? {} : { output: res.output.slice(0, 500) }) });
  plans.clear();
  return res;
}

// ------------------------------------------------------------------ server

const TYPES = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json", ".md": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".zip": "application/zip", ".csv": "text/csv", ".pdf": "application/pdf" };

const CSP_NONE = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** report.html is QAGaze's own page (its content escaped): its one inline script, by hash, so nothing the tested app put in it runs. */
const CSP_REPORT = `${CSP_NONE}; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'sha256-${createHash("sha256").update(REPORT_SCRIPT).digest("base64")}'`;
/** Anything else in a run dir may come from the tested app: shown, never run. */
const CSP_FILE = `sandbox; ${CSP_NONE}; img-src data:; style-src 'unsafe-inline'`;

function send(res, code, body, type = "application/json", csp = CSP_NONE) {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": csp });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const sameToken = (a, b) => {
  const [x, y] = [Buffer.from(String(a ?? "")), Buffer.from(String(b ?? ""))];
  return x.length === y.length && timingSafeEqual(x, y);
};

const attr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
/** dashboard.html with the brand and this response's script nonce filled in. */
function pageHtml(nonce) {
  return readFileSync(PAGE, "utf8").replaceAll("__NONCE__", nonce).replace("__FAVICON__", attr(FAVICON)).replace("__MARK__", markSvg({ size: 24 })).replace("__BRAND_DARK__", BRAND_COLOR_DARK);
}

/** The cookie names the port: browsers share cookies between ports, and every repo's dashboard has its own. */
const cookieName = (port) => `qg_${port}`;

export function createDashboard(qaDir, { token = randomBytes(18).toString("hex"), port = 4477 } = {}) {
  const plans = planCache(qaDir);
  const server = http.createServer(async (req, res) => {
    try {
      const host = String(req.headers.host ?? "");
      const addr = server.address();
      if (![`127.0.0.1:${addr.port}`, `localhost:${addr.port}`].includes(host)) return send(res, 421, "wrong host", "text/plain");
      const url = new URL(req.url, `http://${host}`);
      const cookie = String(req.headers.cookie ?? "").split(/;\s*/).find((x) => x.startsWith(`${cookieName(addr.port)}=`))?.split("=")[1];
      if (url.pathname === "/" && url.searchParams.has("t")) {
        if (!sameToken(url.searchParams.get("t"), token)) return send(res, 403, "This link isn't valid any more: run `qagaze dashboard` for the current one.", "text/plain");
        res.writeHead(303, { Location: "/", "Set-Cookie": `${cookieName(addr.port)}=${token}; HttpOnly; SameSite=Strict; Path=/`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        return res.end();
      }
      if (!sameToken(cookie, token)) return send(res, 403, "Open the link `qagaze dashboard` printed (it ends in ?t=…).", "text/plain");
      if (req.method === "GET" && url.pathname === "/") {
        const nonce = randomBytes(16).toString("base64");
        return send(res, 200, pageHtml(nonce), TYPES[".html"], `${CSP_NONE}; img-src 'self' data:; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`);
      }
      if (req.method === "GET" && url.pathname === "/api/ping") return send(res, 200, { pid: process.pid, qaDir });
      if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, await state(qaDir, plans));
      if (req.method === "GET" && url.pathname === "/api/run") return send(res, 200, runDetail(qaDir, String(url.searchParams.get("id") ?? "")));
      if (req.method === "POST" && url.pathname === "/api/action") {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${host}`) return send(res, 403, { ok: false, output: "cross-origin" });
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { ok: false, output: "json only" });
        let raw = "";
        req.setEncoding("utf8"); // a character may be split between two chunks
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 64_000) return send(res, 413, { ok: false, output: "too big" });
        }
        try {
          const body = JSON.parse(raw || "{}");
          return send(res, 200, await (body?.type === "stop" ? act(qaDir, body, plans) : inTurn(() => act(qaDir, body, plans))));
        } catch (e) {
          return send(res, 400, { ok: false, output: e.message });
        }
      }
      if (req.method === "GET" && url.pathname.startsWith("/runs/")) {
        const found = runFile(qaDir, url.pathname);
        if (!found) return send(res, 404, "not found", "text/plain");
        res.writeHead(200, { "Content-Type": TYPES[path.extname(found.file).toLowerCase()] ?? "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": found.rel === "report.html" ? CSP_REPORT : CSP_FILE });
        return createReadStream(found.file).on("error", () => res.destroy()).pipe(res);
      }
      return send(res, 404, "not found", "text/plain");
    } catch (e) {
      if (res.headersSent) return res.destroy();
      return send(res, e instanceof UsageError ? 404 : 500, { ok: false, output: e.message });
    }
  });
  return { server, token, port };
}

/** The file /runs/<id>/<path> names: { file, rel }, or null when it isn't a file inside that run's folder. */
function runFile(qaDir, pathname) {
  let parts;
  try {
    parts = pathname.split("/").slice(2).map(decodeURIComponent);
  } catch {
    return null; // malformed %-escape
  }
  const [id, ...rest] = parts;
  if (!id || !ID_RE.test(id)) return null;
  try {
    const base = realpathSync(path.join(runsDir(qaDir), id));
    const file = realpathSync(path.resolve(base, rest.join("/") || "report.html"));
    return file.startsWith(base + path.sep) && statSync(file).isFile() ? { file, rel: path.relative(base, file) } : null;
  } catch {
    return null;
  }
}

function listen(server, port, tries = 20) {
  return new Promise((resolve, reject) => {
    const attempt = (p, left) => {
      server.once("error", (e) => (e.code === "EADDRINUSE" && left > 0 && p < 65535 ? attempt(p + 1, left - 1) : reject(e)));
      server.listen(p, "127.0.0.1", () => resolve(server.address().port));
    };
    attempt(port, tries);
  });
}

/**
 * The dashboard dashboard.json describes, if it's really still ours: it answers with our token, from that
 * pid, for this repo. After a crash the pid may belong to another program, which --stop must not end.
 */
async function runningDashboard(qaDir, statePath) {
  const s = readJson(statePath);
  if (!s?.pid || !s.port || !s.url || !pidAlive(s.pid)) return null;
  try {
    const token = new URL(s.url).searchParams.get("t");
    const r = await fetch(`http://127.0.0.1:${s.port}/api/ping`, { headers: { cookie: `${cookieName(s.port)}=${token}` }, signal: AbortSignal.timeout(3000) });
    const who = r.ok ? await r.json() : null;
    return who?.pid === s.pid && who.qaDir === qaDir ? s : null;
  } catch {
    return null;
  }
}

/**
 * What a running dashboard checks every few seconds: dashboard.json is the only way `--stop` and the next `qagaze dashboard`
 * find it. Gone (someone deleted reports/): write it again. It names another dashboard that runs (two started at once),
 * or the repo has had no qa.config.json for a minute (a branch without qagaze/): end. Returns the check.
 */
export function stayFindable(qaDir, statePath, save, end) {
  let without = null; // since when there is no qa.config.json
  return async (now = Date.now()) => {
    if (!existsSync(path.join(qaDir, "qa.config.json"))) {
      without ??= now;
      if (now - without >= 60_000) end("this checkout has no qagaze/ any more");
      return;
    }
    without = null;
    if (readJson(statePath)?.pid === process.pid) return;
    const other = await runningDashboard(qaDir, statePath);
    if (other) return end(`another dashboard of this repo runs: ${other.url}`);
    try {
      save();
    } catch {} // tried again next time
  };
}

export async function cmdDashboard(argv) {
  const args = parseArgs(argv, { port: "string", stop: "bool", help: "bool" });
  if (args.help) return console.log(DASHBOARD_HELP), 0;
  const qaDir = findQaDir();
  const statePath = path.join(qaDir, "reports", STATE_FILE);
  const port = args.port !== undefined ? Number(args.port) : 4477;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError("--port: a port number");
  const running = await runningDashboard(qaDir, statePath);
  if (args.stop) {
    if (running) process.kill(running.pid, "SIGTERM");
    else rmSync(statePath, { force: true }); // left behind by a crash
    return console.log(running ? `stopped the dashboard (pid ${running.pid})` : "no dashboard running for this repo"), 0;
  }
  if (running) {
    console.log(`dashboard already running: ${running.url}`);
    return 0;
  }
  loadConfig(qaDir); // a broken config is said here, not on the page
  const dash = createDashboard(qaDir, { port });
  const actual = await listen(dash.server, port);
  const url = `http://127.0.0.1:${actual}/?t=${dash.token}`;
  const text = JSON.stringify({ pid: process.pid, port: actual, url, startedAt: new Date().toISOString() }, null, 2);
  const save = () => {
    reportsDir(qaDir);
    rmSync(statePath, { force: true });
    writeFileSync(statePath, text, { mode: 0o600 }); // the link in it is the key: readable by this user only
  };
  try {
    save();
  } catch (e) {
    dash.server.close(); // else it would run on without anyone knowing its link
    throw e;
  }
  const cleanup = () => {
    try {
      if (readJson(statePath)?.pid === process.pid) rmSync(statePath, { force: true });
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("SIGHUP", cleanup); // its terminal closed
  setInterval(stayFindable(qaDir, statePath, save, (why) => (console.log(`dashboard ended: ${why}`), cleanup())), 2000);
  console.log(`QAGaze dashboard: ${url}`);
  console.log(c.dim("open the link (its key lets anyone on this machine who has it steer QA: don't share it) · Ctrl-C or `qagaze dashboard --stop` ends it"));
  return new Promise(() => {}); // runs until stopped
}
