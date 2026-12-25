// Turn raw flow results (harness events) into the run dir's machine outputs:
//   results.json  facts for the agent and the report (schema below is a contract; don't rename fields)
//   summary.md    short human/agent overview
//   review.md     the agent's judging worksheet (one entry per step)
//   report.html   the visual report (scripted results only until the agent adds judgments.json)
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { a11yCount, buildReport, crawlLine, crawlNotes, crawlProblems, envLine, frozenWarnings, gateCounts, gateWord, modeLine, notBuiltLine, NOTHING_RAN, nothingRan, reusedLine, timingLine } from "./report.mjs";
import { consoleText, fileWorks, newestRuns, readJson, shortError } from "./util.mjs";
import { stepNumber } from "./flows.mjs";
import { budgetText, evaluateBudgets } from "./budgets.mjs";
import { loadBugs, openBugLines, qaDirOfRun } from "./knowledge.mjs";

/** `crawl` (qagaze crawl only): { settings, pages, brokenLinks, external, skipped }, kept as results.crawl. */
export function buildRunOutputs({ runDir, run, flows, appFailed, strict = false, ignoreRequests = [], crawl = null }) {
  const outFlows = flows.map((f) => shapeFlow(f, runDir, ignoreRequests, run.budgets));
  if (crawl) crawl = { ...crawl, pages: crawl.pages.map((p) => slowPage(p, outFlows[0], run.budgets)) };
  // Flows a QA run skipped because their script isn't built: not a failure, unless --strict (CI).
  const unbuilt = (run.notBuilt ?? []).length;
  const checks = gateChecks(run, outFlows);
  const checksFailed = Object.values(checks).some((x) => x.failed);
  const failed = appFailed || outFlows.some((f) => f.status === "failed" || f.status === "error") || (strict && unbuilt > 0) || checksFailed;
  const stopped = outFlows.filter((f) => f.status === "stopped").length;
  const gate = {
    // stopped: `qagaze stop` cut the run short, so nothing is proven; a stopped flow's failed steps count for nothing.
    // nothing-tested: every flow was skipped, so there was nothing to fail either.
    status: failed ? "failed" : stopped || run.stoppedAll ? "stopped" : nothingRan({ flows: outFlows }) ? "nothing-tested" : "passed",
    total: outFlows.length,
    passed: outFlows.filter((f) => f.status === "passed").length,
    failed: outFlows.filter((f) => f.status === "failed" || f.status === "error").length,
    skipped: outFlows.filter((f) => f.status === "skipped").length,
    unbuilt,
    strict: !!strict,
    stopped,
    appFailed: !!appFailed,
    // Automatic checks (qa.config.json `checks`): one counter each, plus { mode, count, failed } per check.
    a11y: checks.a11y.count,
    budgets: checks.budgets.count,
    checks,
  };
  const results = {
    schema: 1,
    run,
    gate,
    flows: outFlows,
    network: aggregateNetwork(outFlows),
    console: aggregateConsole(outFlows),
    a11y: aggregateA11y(outFlows),
    diff: run.previousRun ? diffRuns(path.dirname(runDir), run, outFlows, crawl) : null,
    ...(crawl ? { crawl } : {}),
  };
  writeFileSync(path.join(runDir, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(path.join(runDir, "summary.md"), summaryMd(results));
  writeFileSync(path.join(runDir, "review.md"), reviewMd(results, qaDirOfRun(runDir)));
  buildReport(runDir, { quiet: true });
  return results;
}

/**
 * The automatic checks the gate counts. Each has a mode from qa.config.json `checks` ("warn": counted
 * and listed; "fail": a count above 0 fails the gate; "off": not run) and counts what it found.
 * A check whose items carry their own mode (budgets) also counts `failing`: the items that fail the gate.
 */
export const GATE_CHECKS = [
  {
    key: "a11y",
    label: "accessibility rule broken",
    mode: (run) => run.checks?.a11y ?? "off",
    // Each rule once per flow; `rules`: once for the whole run.
    count: (flows) => flows.reduce((n, f) => n + (f.a11y?.length ?? 0), 0),
    rules: (flows) => new Set(flows.flatMap((f) => (f.a11y ?? []).map((v) => v.id))).size,
    // Steps the check couldn't look at: in fail mode they fail the gate too, an unchecked page proves nothing.
    unchecked: (flows) => flows.reduce((n, f) => n + unchecked(f), 0),
  },
  {
    key: "budgets",
    label: "budget breach",
    // Per budget and per flow: "fail" when any budget checked runs in fail mode, "off" when none was checked.
    mode: (run, flows) => {
      const all = flows.flatMap((f) => f.budgets ?? []);
      return all.some((b) => b.mode === "fail") ? "fail" : all.length ? "warn" : "off";
    },
    count: (flows) => breaches(flows).length,
    failing: (flows) => breaches(flows).filter((b) => b.mode === "fail").length,
  },
];
const unchecked = (f) => f.steps.filter((s) => s.a11yError).length;
const breaches = (flows) => flows.flatMap((f) => (f.budgets ?? []).filter((b) => b.breached));

/** { a11y: { mode, count, rules, unchecked?, failed }, budgets: { mode, count, failing, failed } } for a run's flows. */
export function gateChecks(run, flows) {
  return Object.fromEntries(
    GATE_CHECKS.map((ch) => {
      const mode = ch.mode(run, flows);
      const count = mode === "off" ? 0 : ch.count(flows);
      if (!ch.failing) {
        const missed = mode === "off" ? 0 : ch.unchecked(flows);
        return [ch.key, { mode, count, rules: mode === "off" ? 0 : ch.rules(flows), ...(missed ? { unchecked: missed } : {}), failed: mode === "fail" && count + missed > 0 }];
      }
      const failing = mode === "off" ? 0 : ch.failing(flows);
      return [ch.key, { mode, count, failing, failed: failing > 0 }];
    }),
  );
}

/**
 * A flow's accessibility violations, each rule once with the first step it appeared in (the runtime
 * already left out a rule + element an earlier step reported on that page): { id, impact, help, helpUrl, step,
 * steps, nodes, targets }.
 */
export function flowA11y(steps) {
  const map = new Map();
  for (const s of steps)
    for (const v of s.a11y ?? []) {
      const e = map.get(v.id);
      if (!e) {
        map.set(v.id, { id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, step: s.index, steps: [s.index], nodes: v.nodes ?? v.targets.length, targets: [...v.targets] });
        continue;
      }
      if (IMPACT_ORDER.indexOf(v.impact) > IMPACT_ORDER.indexOf(e.impact)) e.impact = v.impact;
      if (!e.steps.includes(s.index)) e.steps.push(s.index);
      e.nodes += v.nodes ?? v.targets.length;
      for (const t of v.targets) if (e.targets.length < 5 && !e.targets.includes(t)) e.targets.push(t);
    }
  return [...map.values()].sort((a, b) => IMPACT_ORDER.indexOf(b.impact) - IMPACT_ORDER.indexOf(a.impact) || a.step - b.step);
}
const IMPACT_ORDER = ["minor", "moderate", "serious", "critical"];

/** Accessibility rules broken across the run: { id, impact, help, helpUrl, count, where: ["flow#step"] }. */
function aggregateA11y(flows) {
  const map = new Map();
  for (const f of flows)
    for (const v of f.a11y ?? []) {
      const e = map.get(v.id) ?? { id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, count: 0, where: [] };
      if (IMPACT_ORDER.indexOf(v.impact) > IMPACT_ORDER.indexOf(e.impact)) e.impact = v.impact;
      e.count += v.nodes;
      if (e.where.length < 10) e.where.push(`${f.id}#${v.step}`);
      map.set(v.id, e);
    }
  return [...map.values()].sort((a, b) => IMPACT_ORDER.indexOf(b.impact) - IMPACT_ORDER.indexOf(a.impact) || b.count - a.count);
}

/** "LCP 3612 ms > 2500 ms (fail: fails the gate), worst at step 2 \"open help\"" */
function budgetLine(f, b, crawl) {
  const s = b.step != null ? f.steps.find((x) => x.index === b.step) : null;
  const over = crawl?.pages.filter((p) => p.budgets?.some((x) => x.name === b.name)).length;
  return `${budgetText(b)} (${b.mode === "fail" ? "fail: fails the gate" : b.mode})${s ? `, worst at step ${s.index} "${s.name}"` : ""}${over > 1 ? `; ${over} pages are over it (see Problems)` : ""}`;
}

/** A crawled page with the vitals it is over budget with: a flow's budget names only the worst of its steps, but here each is another page. */
function slowPage(page, flow, budgets) {
  const steps = flow.steps.filter((s) => s.index === page.step);
  const over = evaluateBudgets(budgets, steps).filter((b) => b.breached && ["lcpMs", "cls"].includes(b.name)); // errors and requests are counted on the page already
  return over.length ? { ...page, budgets: over } : page;
}

const a11yLine = (v) => `${v.id} (${v.impact}, ${v.nodes} element${v.nodes === 1 ? "" : "s"}): ${v.help}`;

function shapeFlow(r, runDir, ignoreRequests, runBudgets) {
  const keep = (q) => !ignoreRequests.some((p) => String(q.url).includes(p));
  const steps = [];
  for (const e of r.events) {
    if (e.type === "step") {
      const logged = (e.console ?? []).filter((m) => !(m.url && /^Failed to load resource/.test(m.text) && !keep(m)));
      const failedRequests = (e.failedRequests ?? []).filter(keep);
      steps.push({
        index: e.index,
        name: e.name,
        // The spec step this script step does ("3. …" → 3), "setup" for "setup:" / "0." helpers.
        specStep: specStepOf(e.name),
        status: e.status,
        ms: e.ms,
        error: e.error,
        expect: e.expect,
        screenshot: e.screenshot,
        // A tall page a screen at a time (the snaps): { shown, total }. textLength: only when `text` is cut.
        ...(e.screens ? { screens: e.screens } : {}),
        url: e.url,
        title: e.title,
        text: e.text,
        ...(e.textLength ? { textLength: e.textLength } : {}),
        console: logged,
        failedRequests,
        // The whole counts of console errors and failed requests: the lists above stop at 30.
        ...(e.totals ? { totals: { consoleErrors: e.totals.consoleErrors - (errorsOf(e.console).length - errorsOf(logged).length), failedRequests: e.totals.failedRequests - (e.failedRequests.length - failedRequests.length) } } : {}),
        // Answers the step asked for with `expectStatus`: not counted as failed.
        ...(e.expectedRequests ? { expectedRequests: e.expectedRequests } : {}),
        // Requests that may change data (read-only runs only): [{ method, url }].
        ...(e.writes ? { writes: e.writes } : {}),
        // alert(), confirm(), prompt() and "leave this page?": [{ type, message, action }].
        ...(e.dialogs ? { dialogs: e.dialogs } : {}),
        // The page stopped responding, so there may be no screenshot, text, vitals or accessibility check.
        ...(e.frozen ? { frozen: true } : {}),
        // Web vitals of the step's page: { lcp (ms, null if nothing painted), cls }.
        ...(e.vitals ? { vitals: e.vitals } : {}),
        // axe-core violations new in this step (absent when the check didn't run for it).
        ...(e.a11y ? { a11y: e.a11y } : {}),
        ...(e.a11yError ? { a11yError: e.a11yError } : {}),
        snaps: [],
        notes: [],
      });
    }
  }
  for (const e of r.events) {
    if (e.type !== "snap" && e.type !== "note") continue;
    // snap()/note() run inside a step, so stepIndex already points at that step.
    const s = steps.find((x) => x.index === e.index);
    if (!s) continue;
    if (e.type === "snap") s.snaps.push({ label: e.label, screenshot: e.screenshot });
    else s.notes.push(e.text);
  }
  const errShot = `screens/${r.id}/flow-error.png`;
  const flowErrorShot = existsSync(path.join(runDir, errShot)) ? errShot : undefined;
  return {
    id: r.id,
    title: r.title,
    tags: r.tags,
    spec: r.spec,
    script: r.script,
    scriptState: r.scriptState,
    status: r.status,
    error: r.error,
    ms: r.ms,
    steps,
    a11y: flowA11y(steps),
    // Each budget checked: { name, max, actual, mode, breached, step (where the max happened) }.
    budgets: evaluateBudgets(r.budgets ?? runBudgets, steps),
    trace: traceRows(r.specSteps ?? [], steps, r.status),
    errorScreenshot: flowErrorShot,
    artifacts: r.artifacts,
    // Playwright trace of a failed flow (or one with failed steps): `npx playwright show-trace <run>/<traceZip>`.
    traceZip: r.traceZip,
    harness: r.harness,
  };
}

const errorsOf = (messages) => (messages ?? []).filter((m) => m.type === "error");

function specStepOf(name) {
  const k = stepNumber(name);
  return k.kind === "spec" ? k.n : k.kind === "setup" ? "setup" : null;
}

/** One row per numbered spec step: the script step that did it, its result and screenshot. */
function traceRows(specSteps, steps, flowStatus) {
  return specSteps.map((sp) => {
    const s = steps.find((x) => x.specStep === sp.n);
    return {
      spec: sp.n,
      text: sp.text,
      step: s?.index ?? null,
      name: s?.name ?? null,
      status: s ? s.status : flowStatus === "skipped" ? "skipped" : "not reached",
      screenshot: s?.screenshot ?? null,
    };
  });
}

function traceTable(f) {
  const L = ["| Spec step | Script step | Result | Screenshot |", "|---|---|---|---|"];
  for (const t of f.trace) L.push(`| ${t.spec}. ${cell(t.text)} | ${t.step != null ? `#${t.step} ${cell(t.name)}` : "–"} | ${t.status} | ${t.screenshot ? `\`${t.screenshot}\`` : "–"} |`);
  const extra = f.steps.filter((s) => s.specStep === "setup" || s.specStep === null);
  if (extra.length) L.push("", `Not spec steps: ${extra.map((s) => `#${s.index} ${s.name} (${s.status})`).join("; ")}`);
  return L;
}

function aggregateNetwork(flows) {
  const map = new Map();
  for (const f of flows)
    for (const s of f.steps)
      for (const req of s.failedRequests) {
        const url = String(req.url).replace(/\?.*$/, "");
        const key = `${req.method ?? "GET"} ${url} ${req.status}`;
        const e = map.get(key) ?? { method: req.method ?? "GET", url, status: req.status, error: req.error, count: 0, where: [] };
        e.count++;
        if (e.where.length < 10) e.where.push(`${f.id}#${s.index}`);
        map.set(key, e);
      }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

function aggregateConsole(flows) {
  const map = new Map();
  for (const f of flows)
    for (const s of f.steps)
      for (const m of s.console) {
        if (m.type !== "error") continue;
        const text = consoleText(m).slice(0, 300);
        const e = map.get(text) ?? { text, count: 0, where: [] };
        e.count++;
        if (e.where.length < 10) e.where.push(`${f.id}#${s.index}`);
        map.set(text, e);
      }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

const RAN = new Set(["passed", "failed", "error"]);
/** Build runs, reused state and scripts that changed mid-run are nothing to compare with. */
const isQaRun = (run) => !run.reuse && run.frozen !== false && run.flags?.only?.length !== 1;
const kindOf = (run) => run.kind ?? "run";
/** A crawl's settings: one with another --depth or --start sees other pages. */
const crawlOf = (run) => JSON.stringify(run.flags?.crawl);

/** The results of earlier runs this one can be compared with (same kind, --env, URL and crawl settings; the app started), newest first. */
function* comparableRuns(runsDir, run) {
  const earlier = newestRuns(runsDir).filter((r) => r.id !== run.id && r.at <= Date.parse(run.startedAt)); // an interrupted run has no results
  for (const { id } of earlier.slice(0, 50)) {
    const r = readJson(path.join(runsDir, id, "results.json"));
    if (!r?.run || !Array.isArray(r.flows) || r.gate?.appFailed) continue;
    if (kindOf(r.run) === kindOf(run) && isQaRun(r.run) && crawlOf(r.run) === crawlOf(run) && envLine(r.run) === envLine(run) && r.run.baseUrl === run.baseUrl) yield { ...r, id };
  }
}

/** The run id to compare `run` with: the newest comparable run that ran one of the flows this run ran. Null: none. */
export function findPreviousRun(qaDir, run) {
  const ran = new Set((run.timing?.flows ?? []).filter((f) => RAN.has(f.status)).map((f) => f.id));
  for (const r of comparableRuns(path.join(qaDir, "reports", "runs"), run)) if (r.flows.some((f) => ran.has(f.id) && RAN.has(f.status))) return r.id;
  return null;
}

// A crawl's step names start with the page's position, which moves when a page is added.
const failKey = (f, s) => (!s ? f.id : f.id === "crawl" ? `crawl ${s.name.replace(/^\d+\. /, "")}` : `${f.id}#${s.index} ${s.name}`);
function failures(f) {
  const steps = f.steps.filter((s) => s.status === "failed");
  if (steps.length) return steps.map((s) => failKey(f, s));
  return f.status === "failed" || f.status === "error" ? [failKey(f)] : [];
}

/**
 * Does this crawl show that a page which failed in an earlier one is fine now? Its own step says so, unless the app shows its
 * "not found" page there. Without one, only when the link to it is gone: the crawl left nothing out and read the page that had
 * the link. The ledger asks the same of a crawl's bugs.
 */
function pageFixed(url, before, flow, crawl) {
  const visit = (u) => u && crawl?.pages.find((p) => p.url === u || p.redirectedTo === u);
  const stepOf = (u) => flow.steps.find((s) => failKey(flow, s) === `crawl ${visit(u)?.url ?? u}`);
  const own = stepOf(url);
  if (own) return own.status !== "failed" && !visit(url)?.notFound; // skipped: the link redirects or isn't a page, so it works
  const file = fileWorks(crawl, url);
  if (file != null) return file;
  if (!crawl || crawl.partial || crawl.skipped.some((x) => x.url === url || /^(max pages|depth limit)/.test(x.reason))) return false;
  const from = before?.pages.find((p) => p.url === url)?.from;
  const at = visit(from);
  return at ? !at.error && (at.status < 400 || at.status === 404 || at.status === 410) : stepOf(from)?.status === "skipped";
}

/** What failed or got fixed, flow by flow: each compared with the newest comparable run in which it ran (skipped isn't run). */
function diffRuns(runsDir, run, flows, crawl) {
  const before = new Map(); // flow id -> { run, flow, crawl }
  const wanted = new Set(flows.map((f) => f.id));
  let reached = false;
  for (const r of comparableRuns(runsDir, run)) {
    reached ||= r.id === run.previousRun;
    if (r.id === run.previousRun) for (const f of r.flows) if (RAN.has(f.status)) wanted.add(f.id); // also what this run left out
    for (const f of r.flows) if (wanted.has(f.id) && !before.has(f.id) && RAN.has(f.status)) before.set(f.id, { run: r.id, flow: f, crawl: r.crawl });
    if (reached && before.size === wanted.size) break;
  }
  const d = { previousRun: run.previousRun, newFailures: [], stillFailing: [], fixed: [], notRetested: [], failedNotCompared: [], notComparable: [], olderRun: {} };
  for (const id of wanted) {
    const now = flows.find((f) => f.id === id);
    const failed = now ? failures(now) : [];
    const base = before.get(id);
    if (!base) {
      d.notComparable.push(id);
      d.failedNotCompared.push(...failed);
      continue;
    }
    if (base.run !== run.previousRun) d.olderRun[id] = base.run;
    const was = failures(base.flow);
    d.newFailures.push(...failed.filter((k) => !was.includes(k)));
    d.stillFailing.push(...failed.filter((k) => was.includes(k)));
    // Fixed = failed last time and it passed now (a flow or step that didn't run proves nothing).
    const passed = (k) =>
      id === "crawl" && k !== id
        ? !!now && pageFixed(k.slice("crawl ".length), base.crawl, now, crawl)
        : now?.status === "passed" || now?.steps.some((s) => s.status === "passed" && failKey(now, s) === k);
    for (const k of was.filter((k) => !failed.includes(k))) (passed(k) ? d.fixed : d.notRetested).push(k);
  }
  return d;
}

const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
/** Text from the page or a script on one line, so it can't start a heading or a ticked box of its own. */
const oneLine = (s) => String(s ?? "").replace(/\s*[\r\n]\s*/g, " ");
/** A console message as inline code. */
const inCode = (text) => `\`${oneLine(text).replace(/`/g, "'")}\``;
const cell = (s) => oneLine(s).replace(/\|/g, "\\|");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const writesText = (writes) => [...new Set(writes.map((w) => `${w.method} ${String(w.url).replace(/\?.*$/, "")}`))].join("; ");

function summaryMd(r) {
  const L = [];
  const { run, gate } = r;
  L.push(`# QAGaze ${run.reuse ? "build run (reused state)" : run.kind === "crawl" ? "crawl run" : "QA run"} ${run.id}`);
  L.push("");
  L.push(`- Repo: ${run.repo} · branch \`${run.branch ?? "?"}\` @ \`${(run.sha ?? "").slice(0, 9)}\`${run.dirty ? " (uncommitted changes)" : ""}`);
  L.push(`- Base URL ${run.baseUrl} · ${sec(run.durationMs)} · ${run.engine ?? "playwright"}`);
  L.push(`- **Gate: ${gateWord(gate)}**: ${gateCounts(gate)}${gate.appFailed ? ` · ${run.appError === "restart" ? "app did not come back after a restart" : "app did not start"}` : ""}`);
  if (modeLine(run)) L.push(`- Mode: ${modeLine(run)}`);
  if (run.disabled?.length) L.push(`- Switched off (qagaze flows --enable <id>): ${run.disabled.join(", ")}`);
  if (nothingRan(r)) L.push(`- **Warning:** ${NOTHING_RAN}`);
  if (reusedLine(run)) L.push(`- App: already up when the run began; ${reusedLine(run)}`);
  for (const x of run.restarts ?? []) L.push(`- ${x.line} (${x.how})`);
  if (Object.keys(run.env ?? {}).length) L.push(`- Env (--env): ${Object.entries(run.env).map(([k, v]) => `\`${k}=${v}\``).join(" ")}`);
  if (run.timing) L.push(`- Time (wall clock): ${timingLine(run.timing)}`);
  for (const w of frozenWarnings(run)) L.push(`- **Warning:** ${w}`);
  if (run.frozen && r.flows.some((f) => f.status !== "skipped")) L.push("- Frozen: every flow that ran used its saved, built script; none changed during the run");
  L.push("");
  L.push("| Flow | Status | Steps | Time | Error |");
  L.push("|---|---|---|---|---|");
  for (const f of r.flows)
    L.push(`| ${f.id} | ${f.status} | ${f.steps.filter((s) => s.status === "passed").length}/${f.steps.length} | ${sec(f.ms)} | ${cell(shortError(f.error))} |`);
  const a11yMode = gate.checks?.a11y?.mode ?? "off";
  if (a11yMode !== "off") {
    L.push("", `## Accessibility (${a11yMode}${a11yMode === "fail" ? ": violations fail the gate" : ": listed, the gate ignores them"}; impact ${run.checks?.a11yImpact ?? "serious"} and up)`, "");
    for (const f of r.flows.filter((f) => f.steps.length)) L.push(`- ${f.id}: ${f.a11y.length ? `${plural(f.a11y.length, "rule")} broken: ${f.a11y.map((v) => `${v.id} (${v.impact}, step ${v.step})`).join(", ")}` : unchecked(f) ? "none found" : "none"}${unchecked(f) ? `; ${unchecked(f)} of ${plural(f.steps.length, "step")} not checked (see review.md)` : ""}`);
  }
  const bm = gate.checks?.budgets;
  if (bm && bm.mode !== "off") {
    L.push("", "## Budgets (warn: listed, the gate ignores them; fail: a breach fails the gate)", "");
    const lines = r.flows.flatMap((f) => f.budgets.filter((b) => b.breached).map((b) => `- ${f.id}: ${budgetLine(f, b, r.crawl)}`));
    L.push(...(lines.length ? lines : ["- none breached"]));
  }
  if (r.crawl) L.push("", ...crawlMd(r.crawl));
  const traced = r.flows.filter((f) => f.trace?.length && f.status !== "skipped");
  if (traced.length) {
    L.push("", "## Spec steps", "", "Each numbered step of the flow spec beside the script step that did it.");
    for (const f of traced) L.push("", `### ${f.id}`, "", ...traceTable(f));
  }
  if (r.diff) {
    L.push("", `## Compared with ${r.diff.previousRun}`);
    const older = Object.entries(r.diff.olderRun);
    if (older.length) L.push(`- Not in that run, so compared with the last run that ran them: ${older.map(([id, runId]) => `${id} (${runId})`).join(", ")}`);
    L.push(`- New failures: ${r.diff.newFailures.length ? r.diff.newFailures.join("; ") : "none"}`);
    if (r.diff.failedNotCompared.length) L.push(`- Failed, with no earlier run to compare with: ${r.diff.failedNotCompared.join("; ")}`);
    L.push(`- Fixed: ${r.diff.fixed.length ? r.diff.fixed.join("; ") : "none"}`);
    if (r.diff.stillFailing.length) L.push(`- Still failing: ${r.diff.stillFailing.join("; ")}`);
    if (r.diff.notRetested.length) L.push(`- Failed last time, not retested (skipped, not run, or the app's "not found" page): ${r.diff.notRetested.join("; ")}`);
  }
  const writes = r.flows.flatMap((f) => f.steps.filter((s) => s.writes?.length).map((s) => `- ${f.id}#${s.index}: ${writesText(s.writes)}`));
  if (writes.length) L.push("", "## Writes seen in this read-only run", "", "Signing in needs one, and some reads are sent as POST. Check the rest: a flow with `data: read` shouldn't change anything.", ...writes);
  if (r.network.length) {
    L.push("", "## Failed requests");
    for (const n of r.network.slice(0, 20)) L.push(`- ${n.method} ${n.url} → ${n.status || n.error || "failed"} ×${n.count} (${n.where.join(", ")})`);
    if (r.network.length > 20) L.push(`- … ${r.network.length - 20} more in results.json (\`network\`)`);
  }
  if (r.console.length) {
    L.push("", "## Console errors");
    for (const m of r.console.slice(0, 20)) L.push(`- ×${m.count} ${inCode(m.text)} (${m.where.join(", ")})`);
    if (r.console.length > 20) L.push(`- … ${r.console.length - 20} more in results.json (\`console\`)`);
  }
  const nb = notBuiltLine(run);
  if (nb) L.push("", nb);
  L.push("");
  return L.join("\n");
}

function reviewMd(r, qaDir) {
  const L = [];
  L.push(`# QAGaze review worksheet: ${r.run.id}`);
  L.push("");
  L.push("Agent: for every step below, open the screenshot with your image tool and compare it with `expect`,");
  L.push("the flow spec's *What good looks like* and *Watch for*, and the console/network lines. Record the result");
  L.push("in `judgments.json` (format: qagaze/AGENTS.md; `qagaze report --draft` writes one to fill in), then run");
  L.push("`qagaze report`. Failed scripted checks are facts: triage them, never mark them as passing. Black boxes in");
  L.push("screenshots and [MASKED] in the text are QAGaze's masks over password and key fields, not a bug.");
  L.push("");
  if (r.run.kind === "crawl") {
    L.push("**Crawl run**: one step per page, no flow spec, so there's no intent review (no `matches_spec`).");
    L.push("Judge each page's screenshots (a tall page has one per screen) against its `expect` (the page renders");
    L.push("its content, no error page, blank screen or broken layout), and triage the broken and probably broken");
    L.push("links, uncaught errors, console errors and failed requests in the crawl table below.");
    if (r.crawl) L.push("", ...crawlMd(r.crawl));
  } else {
    L.push("**Intent review** (every passed flow): walk its step screenshots in order beside the spec steps in");
    L.push("the table and confirm the journey is the one the spec describes: the right page, the right data, the");
    L.push("choice the spec names, the result it asks for. Record `matches_spec: \"yes\"` or `\"no\"` with a one-line");
    L.push("`spec_reason` for every step. A \"no\" (wrong item, a skipped choice, a check that passed on the wrong");
    L.push("element) is a script bug: triage it `test-bug` and list the flow as \"needs rebuild\" in the report.");
    L.push("`qagaze report` refuses a pass with any \"no\".");
    L.push("");
    L.push("The scripts are frozen for this run: don't edit them or rerun flows to get a pass. Judging adds");
    L.push("findings; it never changes a result. Rebuilding a script is a separate pass (AGENTS.md section C),");
    L.push("followed by a new run.");
  }
  L.push("");
  L.push(`Gate: **${gateWord(r.gate)}** · ${plural(r.flows.reduce((n, f) => n + f.steps.length, 0), "step")} in ${plural(r.flows.length, "flow")}`);
  if (envLine(r.run)) L.push("", `Run with --env ${envLine(r.run)}`);
  const am = r.gate.checks?.a11y;
  if (am && am.mode !== "off")
    L.push(
      "",
      `Accessibility (axe-core, \`checks.a11y: ${am.mode}\`): ${a11yCount(am)} at impact ${r.run.checks?.a11yImpact ?? "serious"} and up, listed under the step that first showed them. ${am.mode === "fail" ? "They fail the gate." : "They don't fail the gate."} Judge each: a real barrier is a finding (category \`accessibility\`).`,
    );
  const bc = r.gate.checks?.budgets;
  if (bc && bc.mode !== "off")
    L.push(
      "",
      `Budgets (console errors, failed requests, LCP, CLS): ${bc.count} breach${bc.count === 1 ? "" : "es"}${bc.failing ? `, ${bc.failing} in fail mode (they fail the gate)` : ""}, listed under the flow and at the step where the worst value happened. Judge each: a real slowdown, layout jump or error is a finding (category \`performance\`, \`console\` or \`network\`).`,
    );
  // Bugs only the agent can see close when it says so, so it has to know which ones to look for.
  const bugs = qaDir ? loadBugs(qaDir) : new Map();
  const known = (flow) => {
    const lines = openBugLines(bugs, flow, r.run);
    if (lines.length) L.push("", `Open bugs ${flow ? "seen in this flow" : "tied to no flow"}. Look for each. Still there: add it to \`findings\` with the same title. Gone: one found by a check closes by itself when that check passes; for any other, add its id to \`fixed\`.`, ...lines);
  };
  known(null);
  for (const f of r.flows) {
    const seenRules = new Set();
    L.push("", `## ${f.id}: ${f.title}  (${f.status}${f.error ? `: ${shortError(f.error)}` : ""})`);
    if (f.spec) L.push(`Spec: \`qagaze/${f.spec}\` · script: ${f.script ? `\`qagaze/${f.script}\`` : "none"}${f.scriptState !== "ok" ? ` · script ${f.scriptState}` : ""}`);
    if (f.errorScreenshot) L.push(`Flow error screenshot: \`${f.errorScreenshot}\``);
    if (f.traceZip) L.push(`Playwright trace: \`${f.traceZip}\` (open it with \`npx playwright show-trace ${f.traceZip}\` from the run dir)`);
    if (f.status !== "skipped") known(f.id);
    for (const b of (f.budgets ?? []).filter((b) => b.breached)) L.push(`- budget breached: ${budgetLine(f, b, r.crawl)}`);
    if (f.trace?.length && f.status !== "skipped") L.push("", ...traceTable(f));
    for (const s of f.steps) {
      const sp = typeof s.specStep === "number" ? f.trace?.find((t) => t.spec === s.specStep) : null;
      L.push("", `### ${f.id} #${s.index} ${s.name}: ${s.status} (${sec(s.ms)})`);
      if (s.status === "skipped") {
        L.push(`- skipped by the script, nothing to judge${s.error ? `: ${oneLine(s.error)}` : ""}`);
        continue;
      }
      L.push(`- [ ] judged`);
      if (sp) L.push(`- [ ] matches spec step ${sp.spec}: ${sp.text}`);
      else if (s.specStep === "setup") L.push(`- [ ] matches spec: setup step (not in the spec); check it set up what the flow needs`);
      if (s.expect) L.push(`- expect: ${oneLine(s.expect)}`);
      if (s.screenshot) L.push(`- screenshot: \`${s.screenshot}\``);
      for (const sn of s.snaps) L.push(`- extra screenshot (${oneLine(sn.label)}): \`${sn.screenshot}\``);
      if (s.screens?.total > s.screens?.shown) L.push(`- the screenshots stop at screen ${s.screens.shown} of ${s.screens.total}: the page goes on below`);
      if (s.textLength) L.push(`- page text (results.json) cut at ${s.text.length} of ${s.textLength} characters`);
      if (s.url) L.push(`- page: ${s.url}${s.title ? ` · "${oneLine(s.title)}"` : ""}`);
      if (s.error) L.push(`- error: ${s.error.replace(/\r\n?|\n/g, " ⏎ ").slice(0, 2000)}`);
      for (const d of s.dialogs ?? []) L.push(`- dialog (${d.type}, ${d.action}): "${d.message.replace(/\s+/g, " ")}"`);
      const errs = errorsOf(s.console);
      if (errs.length) L.push(`- console errors (${s.totals?.consoleErrors ?? errs.length}): ${errs.slice(0, 5).map((m) => inCode(consoleText(m).slice(0, 300))).join("; ")}`);
      const requests = (list) => list.slice(0, 5).map((q) => `${q.method} ${q.url.replace(/\?.*$/, "")} → ${q.status || q.error}`).join("; ");
      if (s.failedRequests.length) L.push(`- failed requests (${s.totals?.failedRequests ?? s.failedRequests.length}): ${requests(s.failedRequests)}`);
      if (s.expectedRequests?.length) L.push(`- expected error answers (the step's \`expectStatus\`, not counted): ${requests(s.expectedRequests)}`);
      if (s.writes?.length) L.push(`- writes seen in a read-only run (check them): ${writesText(s.writes)}`);
      for (const n of s.notes) L.push(`- note: ${oneLine(n)}`);
      if (s.vitals) L.push(`- vitals: LCP ${s.vitals.lcp ?? "–"} ms · CLS ${s.vitals.cls}`);
      for (const b of (f.budgets ?? []).filter((b) => b.breached && b.step === s.index)) L.push(`- budget breached, worst here: ${budgetText(b)} (${b.mode})`);
      if (s.a11y?.length) {
        L.push(`- accessibility (${s.a11y.length}, new in this step; judge them, category \`accessibility\`):`);
        for (const v of s.a11y) {
          if (seenRules.has(v.id)) {
            L.push(`  - ${v.id} again: ${plural(v.nodes ?? v.targets.length, "more element")} (selectors in results.json)`);
            continue;
          }
          seenRules.add(v.id);
          L.push(`  - ${a11yLine(v)} · ${v.targets.map((t) => `\`${t.replace(/`/g, "'")}\``).join(", ")} · ${v.helpUrl}${v.summary ? ` · ${oneLine(v.summary)}` : ""}`);
        }
      }
      if (s.a11yError) L.push(`- ${s.a11yError}`);
    }
    for (const a of f.artifacts ?? []) L.push(`- artifact ${a.name}: ${a.path ? `\`${a.path}\` (${a.bytes} bytes${a.contentType ? `, ${a.contentType}` : ""})` : `failed: ${a.error}`}`);
  }
  const nb = notBuiltLine(r.run);
  if (nb) L.push("", `${nb} (A QA run never builds them; list them in report.md with this line.)`);
  L.push("");
  return L.join("\n");
}

/** The crawl section of summary.md / review.md: a table of pages, then broken, external and skipped links. */
function crawlMd(cr) {
  const L = ["## Crawl", "", `${crawlLine(cr)}. Start ${[cr.settings?.start ?? "/"].flat().join(", ")}, depth ${cr.settings?.depth ?? "?"}, max ${cr.settings?.maxPages ?? "?"} pages.`, ""];
  const notes = crawlNotes(cr);
  if (notes.length) L.push(...notes.map((x) => `- **Note:** ${oneLine(x)}`), "");
  L.push("| # | Page | Status | From | Depth | Problems |", "|---|---|---|---|---|---|");
  cr.pages.forEach((p, i) => L.push(`| ${p.step ?? i + 1} | ${cell(p.url)}${p.redirectedTo ? ` → ${cell(p.redirectedTo)}` : ""} | ${p.status ?? "–"} | ${cell(p.from ?? "start")} | ${p.depth} | ${cell(crawlProblems(p).join("; "))} |`));
  if (cr.brokenLinks.length) {
    L.push("", "### Broken links");
    for (const b of cr.brokenLinks) L.push(`- ${b.url} → ${b.status || "didn't load"} (linked from ${b.from})`);
  }
  const notFound = cr.pages.filter((p) => p.notFound);
  if (notFound.length) {
    L.push("", `### Probably broken: answer 200 but show the app's "not found" page (the gate ignores them)`);
    for (const p of notFound) L.push(`- ${p.url} (${p.from ? `linked from ${p.from}` : "a start page"})`);
  }
  if (cr.external.length) {
    L.push("", "### External links (not visited)");
    for (const x of cr.external) L.push(`- ${x.url}${x.from ? ` (from ${x.from})` : ""}`);
  }
  if (cr.skipped.length) {
    L.push("", "### Skipped");
    for (const x of cr.skipped) L.push(`- ${x.url}: ${x.reason}${x.from ? ` (from ${x.from})` : ""}`);
  }
  return L;
}
