// Turn raw flow results (harness events) into the run dir's machine outputs:
//   results.json  facts for the agent and the report (schema below is a contract; don't rename fields)
//   summary.md    short human/agent overview
//   review.md     the agent's judging worksheet (one entry per step)
//   report.html   the visual report (scripted results only until the agent adds judgments.json)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildReport, crawlLine, crawlProblems, frozenWarnings, gateCounts, modeLine, notBuiltLine, NOTHING_RAN, nothingRan, timingLine } from "./report.mjs";
import { stepNumber } from "./flows.mjs";
import { budgetText, evaluateBudgets } from "./budgets.mjs";

/** `crawl` (qagaze crawl only): { settings, pages, brokenLinks, external, skipped }, kept as results.crawl. */
export function buildRunOutputs({ runDir, run, flows, notRun, appFailed, strict = false, ignoreRequests = [], crawl = null }) {
  const outFlows = flows.map((f) => shapeFlow(f, runDir, ignoreRequests, run.budgets));
  // Flows a QA run skipped because their script isn't built: not a failure, unless --strict (CI).
  const unbuilt = (run.notBuilt ?? []).length;
  const checks = gateChecks(run, outFlows);
  const checksFailed = Object.values(checks).some((x) => x.failed);
  const failed = appFailed || outFlows.some((f) => f.status === "failed" || f.status === "error") || (strict && unbuilt > 0) || checksFailed;
  const stopped = outFlows.filter((f) => f.status === "stopped").length;
  const gate = {
    // stopped: no check failed, but a flow was cut short by `qagaze stop`, so nothing is proven.
    status: failed ? "failed" : stopped ? "stopped" : "passed",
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
  const prev = run.previousRun ? readJson(path.join(runDir, "..", run.previousRun, "results.json")) : null;
  const results = {
    schema: 1,
    run,
    gate,
    flows: outFlows,
    notRun,
    network: aggregateNetwork(outFlows),
    console: aggregateConsole(outFlows),
    a11y: aggregateA11y(outFlows),
    diff: prev ? diffRuns(prev, outFlows) : null,
    ...(crawl ? { crawl } : {}),
  };
  writeFileSync(path.join(runDir, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(path.join(runDir, "summary.md"), summaryMd(results));
  writeFileSync(path.join(runDir, "review.md"), reviewMd(results));
  buildReport(runDir, { quiet: true });
  return results;
}

/**
 * The automatic checks the gate counts. Each has a mode from qa.config.json `checks` ("warn": counted
 * and listed; "fail": a count above 0 fails the gate; "off": not run) and counts what it found.
 * A check whose items carry their own mode (budgets) also counts `failing`: the items that fail the gate.
 */
export const GATE_CHECKS = [
  { key: "a11y", label: "a11y violation", mode: (run) => run.checks?.a11y ?? "off", count: (flows) => flows.reduce((n, f) => n + (f.a11y?.length ?? 0), 0) },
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
const breaches = (flows) => flows.flatMap((f) => (f.budgets ?? []).filter((b) => b.breached));

/** { a11y: { mode, count, failed }, budgets: { mode, count, failing, failed } } for a run's flows. */
export function gateChecks(run, flows) {
  return Object.fromEntries(
    GATE_CHECKS.map((ch) => {
      const mode = ch.mode(run, flows);
      const count = mode === "off" ? 0 : ch.count(flows);
      if (!ch.failing) return [ch.key, { mode, count, failed: mode === "fail" && count > 0 }];
      const failing = mode === "off" ? 0 : ch.failing(flows);
      return [ch.key, { mode, count, failing, failed: failing > 0 }];
    }),
  );
}

/**
 * A flow's accessibility violations, each rule once with the first step it appeared in (the runtime
 * already left out a rule + element an earlier step reported): { id, impact, help, helpUrl, step,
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
function budgetLine(f, b) {
  const s = b.step != null ? f.steps.find((x) => x.index === b.step) : null;
  return `${budgetText(b)} (${b.mode === "fail" ? "fail: fails the gate" : b.mode})${s ? `, worst at step ${s.index} "${s.name}"` : ""}`;
}

const a11yLine = (v) => `${v.id} (${v.impact}, ${v.nodes} element${v.nodes === 1 ? "" : "s"}): ${v.help}`;

function shapeFlow(r, runDir, ignoreRequests, runBudgets) {
  const keep = (q) => !ignoreRequests.some((p) => String(q.url).includes(p));
  const steps = [];
  for (const e of r.events) {
    if (e.type === "step") {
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
        url: e.url,
        title: e.title,
        text: e.text,
        console: e.console ?? [],
        failedRequests: (e.failedRequests ?? []).filter(keep),
        // axe-core violations new in this step (absent when the check didn't run for it).
        // Web vitals of the step's page: { lcp (ms, null if nothing painted), cls }.
        ...(e.vitals ? { vitals: e.vitals } : {}),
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
        const text = m.text.slice(0, 300);
        const e = map.get(text) ?? { text, count: 0, where: [] };
        e.count++;
        if (e.where.length < 10) e.where.push(`${f.id}#${s.index}`);
        map.set(text, e);
      }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

const failKey = (f, s) => (s ? `${f.id}#${s.index} ${s.name}` : `${f.id}`);
function failures(flows) {
  const keys = new Set();
  for (const f of flows) {
    const failedSteps = f.steps.filter((s) => s.status === "failed");
    if (failedSteps.length) failedSteps.forEach((s) => keys.add(failKey(f, s)));
    else if (f.status === "failed" || f.status === "error") keys.add(failKey(f));
  }
  return keys;
}
function diffRuns(prev, flows) {
  const before = failures(prev.flows ?? []);
  const now = failures(flows);
  const ranBefore = new Set((prev.flows ?? []).map((f) => f.id));
  return {
    previousRun: prev.run?.id,
    newFailures: [...now].filter((k) => !before.has(k)),
    stillFailing: [...now].filter((k) => before.has(k)),
    // Fixed = failed last time and its flow ran to a pass now (a skipped flow proves nothing).
    fixed: [...before].filter((k) => !now.has(k) && flows.some((f) => f.id === k.split("#")[0].split(" ")[0] && f.status === "passed")),
    notRetested: [...before].filter((k) => !now.has(k) && !flows.some((f) => f.id === k.split("#")[0].split(" ")[0] && f.status === "passed")),
    notComparable: flows.filter((f) => !ranBefore.has(f.id)).map((f) => f.id),
  };
}

const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function summaryMd(r) {
  const L = [];
  const { run, gate } = r;
  L.push(`# QAGaze ${run.reuse ? "build run (reused state)" : run.kind === "crawl" ? "crawl run" : "QA run"} ${run.id}`);
  L.push("");
  L.push(`- Repo: ${run.repo} · branch \`${run.branch ?? "?"}\` @ \`${(run.sha ?? "").slice(0, 9)}\`${run.dirty ? " (uncommitted changes)" : ""}`);
  L.push(`- Base URL ${run.baseUrl} · ${sec(run.durationMs)} · ${run.engine ?? "playwright"}`);
  L.push(`- **Gate: ${gate.status.toUpperCase()}**: ${gateCounts(gate)}${r.notRun.length ? `, ${r.notRun.length} not run` : ""}${gate.appFailed ? " · app did not start" : ""}`);
  if (modeLine(run)) L.push(`- Mode: ${modeLine(run)}`);
  if (run.disabled?.length) L.push(`- Switched off (qagaze flows --enable <id>): ${run.disabled.join(", ")}`);
  if (nothingRan(r)) L.push(`- **Warning:** ${NOTHING_RAN}`);
  for (const x of run.restarts ?? []) L.push(`- ${x.line} (${x.how})`);
  if (Object.keys(run.env ?? {}).length) L.push(`- Env (--env): ${Object.entries(run.env).map(([k, v]) => `\`${k}=${v}\``).join(" ")}`);
  if (run.timing) L.push(`- Time (wall clock): ${timingLine(run.timing)}`);
  for (const w of frozenWarnings(run)) L.push(`- **Warning:** ${w}`);
  if (run.frozen) L.push("- Frozen: every flow that ran used its saved, built script; none changed during the run");
  L.push("");
  L.push("| Flow | Status | Steps | Time | Error |");
  L.push("|---|---|---|---|---|");
  for (const f of r.flows)
    L.push(`| ${f.id} | ${f.status} | ${f.steps.filter((s) => s.status === "passed").length}/${f.steps.length} | ${sec(f.ms)} | ${cell(f.error?.split("\n")[0]?.slice(0, 160))} |`);
  const a11yMode = gate.checks?.a11y?.mode ?? "off";
  if (a11yMode !== "off") {
    L.push("", `## Accessibility (${a11yMode}${a11yMode === "fail" ? ": violations fail the gate" : ": listed, the gate ignores them"}; impact ${run.checks?.a11yImpact ?? "serious"} and up)`, "");
    for (const f of r.flows.filter((f) => f.steps.length)) L.push(`- ${f.id}: ${f.a11y.length ? `${f.a11y.length} violation${f.a11y.length === 1 ? "" : "s"}: ${f.a11y.map((v) => `${v.id} (${v.impact}, step ${v.step})`).join(", ")}` : "none"}`);
  }
  const bm = gate.checks?.budgets;
  if (bm && bm.mode !== "off") {
    L.push("", "## Budgets (warn: listed, the gate ignores them; fail: a breach fails the gate)", "");
    const lines = r.flows.flatMap((f) => f.budgets.filter((b) => b.breached).map((b) => `- ${f.id}: ${budgetLine(f, b)}`));
    L.push(...(lines.length ? lines : ["- none breached"]));
  }
  if (r.crawl) L.push("", ...crawlMd(r.crawl));
  const traced = r.flows.filter((f) => f.trace?.length && f.status !== "skipped");
  if (traced.length) {
    L.push("", "## Spec steps", "", "Each numbered step of the flow spec beside the script step that did it.");
    for (const f of traced) L.push("", `### ${f.id}`, "", ...traceTable(f));
  }
  if (r.notRun.length) {
    L.push("", "## Not run");
    for (const n of r.notRun) L.push(`- ${n.id}: ${n.reason}`);
  }
  if (r.diff) {
    L.push("", `## Compared with ${r.diff.previousRun}`);
    L.push(`- New failures: ${r.diff.newFailures.length ? r.diff.newFailures.join("; ") : "none"}`);
    L.push(`- Fixed: ${r.diff.fixed.length ? r.diff.fixed.join("; ") : "none"}`);
    if (r.diff.stillFailing.length) L.push(`- Still failing: ${r.diff.stillFailing.join("; ")}`);
    if (r.diff.notRetested.length) L.push(`- Failed last time, not retested (skipped or not run): ${r.diff.notRetested.join("; ")}`);
  }
  if (r.network.length) {
    L.push("", "## Failed requests");
    for (const n of r.network.slice(0, 20)) L.push(`- ${n.method} ${n.url} → ${n.status || n.error || "failed"} ×${n.count} (${n.where.join(", ")})`);
  }
  if (r.console.length) {
    L.push("", "## Console errors");
    for (const m of r.console.slice(0, 20)) L.push(`- ×${m.count} \`${m.text.replace(/`/g, "'")}\` (${m.where.join(", ")})`);
  }
  const nb = notBuiltLine(run);
  if (nb) L.push("", nb);
  L.push("");
  return L.join("\n");
}

function reviewMd(r) {
  const L = [];
  L.push(`# QAGaze review worksheet: ${r.run.id}`);
  L.push("");
  L.push("Agent: for every step below, open the screenshot with your image tool and compare it with `expect`,");
  L.push("the flow spec's *What good looks like* and *Watch for*, and the console/network lines. Record the result");
  L.push("in `judgments.json` (format: qagaze/AGENTS.md), then run `qagaze report`. Failed scripted checks");
  L.push("are facts: triage them, never mark them as passing.");
  L.push("");
  if (r.run.kind === "crawl") {
    L.push("**Crawl run**: one step per page, no flow spec, so there's no intent review (no `matches_spec`).");
    L.push("Judge each page's screenshot against its `expect` (the page renders its content, no error page,");
    L.push("blank screen or broken layout), and triage the broken links, uncaught errors, console errors and");
    L.push("failed requests in the crawl table below.");
    L.push("", ...crawlMd(r.crawl ?? { pages: [], brokenLinks: [], external: [], skipped: [] }));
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
  L.push(`Gate: **${r.gate.status.toUpperCase()}** · ${r.flows.reduce((n, f) => n + f.steps.length, 0)} steps in ${r.flows.length} flows`);
  const am = r.gate.checks?.a11y;
  if (am && am.mode !== "off")
    L.push(
      "",
      `Accessibility (axe-core, \`checks.a11y: ${am.mode}\`): ${am.count} violation${am.count === 1 ? "" : "s"} at impact ${r.run.checks?.a11yImpact ?? "serious"} and up, listed under the step that first showed them. ${am.mode === "fail" ? "They fail the gate." : "They don't fail the gate."} Judge each: a real barrier is a finding (category \`accessibility\`).`,
    );
  const bc = r.gate.checks?.budgets;
  if (bc && bc.mode !== "off")
    L.push(
      "",
      `Budgets (console errors, failed requests, LCP, CLS): ${bc.count} breach${bc.count === 1 ? "" : "es"}${bc.failing ? `, ${bc.failing} in fail mode (they fail the gate)` : ""}, listed under the flow and at the step where the worst value happened. Judge each: a real slowdown, layout jump or error is a finding (category \`performance\`, \`console\` or \`network\`).`,
    );
  for (const f of r.flows) {
    L.push("", `## ${f.id}: ${f.title}  (${f.status}${f.error ? `: ${f.error.split("\n")[0].slice(0, 200)}` : ""})`);
    if (f.spec) L.push(`Spec: \`qagaze/${f.spec}\` · script: ${f.script ? `\`qagaze/${f.script}\`` : "none"}${f.scriptState !== "ok" ? ` · script ${f.scriptState}` : ""}`);
    if (f.errorScreenshot) L.push(`Flow error screenshot: \`${f.errorScreenshot}\``);
    if (f.traceZip) L.push(`Playwright trace: \`${f.traceZip}\` (open it with \`npx playwright show-trace ${f.traceZip}\` from the run dir)`);
    for (const b of (f.budgets ?? []).filter((b) => b.breached)) L.push(`- budget breached: ${budgetLine(f, b)}`);
    if (f.trace?.length && f.status !== "skipped") L.push("", ...traceTable(f));
    for (const s of f.steps) {
      const sp = typeof s.specStep === "number" ? f.trace?.find((t) => t.spec === s.specStep) : null;
      L.push("", `### ${f.id} #${s.index} ${s.name}: ${s.status} (${sec(s.ms)})`);
      L.push(`- [ ] judged`);
      if (sp) L.push(`- [ ] matches spec step ${sp.spec}: ${sp.text}`);
      else if (s.specStep === "setup") L.push(`- [ ] matches spec: setup step (not in the spec); check it set up what the flow needs`);
      if (s.expect) L.push(`- expect: ${s.expect}`);
      if (s.screenshot) L.push(`- screenshot: \`${s.screenshot}\``);
      for (const sn of s.snaps) L.push(`- extra screenshot (${sn.label}): \`${sn.screenshot}\``);
      if (s.url) L.push(`- page: ${s.url}${s.title ? ` · "${s.title}"` : ""}`);
      if (s.error) L.push(`- error: ${s.error.replace(/\n/g, " ⏎ ").slice(0, 600)}`);
      const errs = s.console.filter((m) => m.type === "error");
      if (errs.length) L.push(`- console errors (${errs.length}): ${errs.slice(0, 5).map((m) => `\`${m.text.slice(0, 160).replace(/`/g, "'")}\``).join("; ")}`);
      if (s.failedRequests.length) L.push(`- failed requests (${s.failedRequests.length}): ${s.failedRequests.slice(0, 5).map((q) => `${q.method} ${q.url.replace(/\?.*$/, "")} → ${q.status || q.error}`).join("; ")}`);
      for (const n of s.notes) L.push(`- note: ${n}`);
      if (s.vitals) L.push(`- vitals: LCP ${s.vitals.lcp ?? "–"} ms · CLS ${s.vitals.cls}`);
      for (const b of (f.budgets ?? []).filter((b) => b.breached && b.step === s.index)) L.push(`- budget breached, worst here: ${budgetText(b)} (${b.mode})`);
      if (s.a11y?.length) {
        L.push(`- accessibility (${s.a11y.length}, new in this step; judge them, category \`accessibility\`):`);
        for (const v of s.a11y) L.push(`  - ${a11yLine(v)} · ${v.targets.map((t) => `\`${t.replace(/`/g, "'")}\``).join(", ")} · ${v.helpUrl}`);
      }
      if (s.a11yError) L.push(`- ${s.a11yError}`);
    }
    for (const a of f.artifacts ?? []) L.push(`- artifact ${a.name}: ${a.path ? `\`${a.path}\` (${a.bytes} bytes${a.contentType ? `, ${a.contentType}` : ""})` : `failed: ${a.error}`}`);
  }
  if (r.notRun.length) {
    L.push("", "## Not run (write or refresh these scripts)");
    for (const n of r.notRun) L.push(`- ${n.id}: ${n.reason}`);
  }
  const nb = notBuiltLine(r.run);
  if (nb) L.push("", `${nb} (A QA run never builds them; list them in report.md with this line.)`);
  L.push("");
  return L.join("\n");
}

/** The crawl section of summary.md / review.md: a table of pages, then broken, external and skipped links. */
function crawlMd(cr) {
  const L = ["## Crawl", "", `${crawlLine(cr)}. Start ${cr.settings?.start ?? "/"}, depth ${cr.settings?.depth ?? "?"}, max ${cr.settings?.maxPages ?? "?"} pages.`, ""];
  L.push("| # | Page | Status | From | Depth | Problems |", "|---|---|---|---|---|---|");
  cr.pages.forEach((p, i) => L.push(`| ${i + 1} | ${cell(p.url)}${p.redirectedTo ? ` → ${cell(p.redirectedTo)}` : ""} | ${p.status ?? "–"} | ${cell(p.from ?? "start")} | ${p.depth} | ${cell(crawlProblems(p).join("; "))} |`));
  if (cr.brokenLinks.length) {
    L.push("", "### Broken links");
    for (const b of cr.brokenLinks) L.push(`- ${b.url} → ${b.status || "didn't load"} (linked from ${b.from})`);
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

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
