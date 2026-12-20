// report.html (self-contained page next to its screenshots) + judgments.json validation.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { c, parseArgs, readJson, resolveRunDir } from "./util.mjs";
import { LEDGER_LABEL, ledgerLine, ledgerMarkdown, ledgerSkipReason, qaDirOfRun, updateLedger, withBlock, withLedgerBlock } from "./knowledge.mjs";
import { decisionsLine, decisionsMarkdown, loadDecisions, reviewLines, ruleFindings, WONTFIX_KINDS } from "./decisions.mjs";

export const VERDICTS = ["pass", "pass-with-issues", "fail", "inconclusive"];
export const SEVERITIES = ["blocker", "major", "minor", "info"];
export const CATEGORIES = ["product-bug", "visual", "content", "ux", "accessibility", "performance", "network", "console", "test-bug", "environment", "flaky"];
export const SOURCES = ["check", "agent", "network", "console"];
const STEP_VERDICTS = ["ok", "issue", "fail", "not-viewed"];
const MATCHES_SPEC = ["yes", "no"];

export const REPORT_HELP = `qa-assist report [run-dir]

Validate <run>/judgments.json (written by the agent), rebuild <run>/report.html and update the bug
ledger in qa-assist/knowledge/bugs (new, recurring, regressed; open bugs whose flow passed → fixed).
Findings an active decision in qa-assist/knowledge/decisions matches get \`suppressed: <decision id>\`
in judgments.json and move to "Accepted by decisions": they don't count toward the findings or the
verdict. A failed scripted check is never suppressed (the gate is facts); it gets \`decision: <id>\`.
Default run: qa-assist/reports/latest. Exit 2 if judgments.json is invalid.`;

export function cmdReport(argv) {
  const args = parseArgs(argv, { help: "bool", open: "bool" });
  if (args.help) return console.log(REPORT_HELP), 0;
  const runDir = resolveRunDir(args._[0]);
  const { errors, warnings, ledger, decisions } = buildReport(runDir);
  for (const w of warnings) console.log(c.yellow(`warning: ${w}`));
  for (const e of errors) console.log(c.red(`error: ${e}`));
  if (ledger) console.log(`bug ledger: ${ledgerLine(ledger)} (qa-assist bugs)`);
  if (decisions?.all.length) {
    console.log(`decisions: ${decisionsLine(decisions.ruled, decisions.all)} (qa-assist decisions)`);
    for (const x of reviewLines(decisions.all)) console.log(c.yellow(`decision to review: ${x.replace(/`/g, "")}`));
  }
  console.log(`report: ${path.join(runDir, "report.html")}`);
  const nb = notBuiltLine(JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8")).run);
  if (nb) console.log(nb);
  return errors.length ? 2 : 0;
}

export { resolveRunDir };

/**
 * Check the agent's judgments against the run. Returns { errors, warnings }. `suppressed`: indexes of findings
 * an active decision accepts; they don't push the verdict (the gate rules still apply in full).
 */
export function validateJudgments(j, results, runDir, { suppressed = new Set() } = {}) {
  const errors = [];
  const warnings = [];
  const flows = new Map(results.flows.map((f) => [f.id, f]));
  const stepOf = (flow, step) => flows.get(flow)?.steps.find((s) => s.index === step);
  if (!j || typeof j !== "object") return { errors: ["judgments.json is not a JSON object"], warnings };
  if (!VERDICTS.includes(j.verdict)) errors.push(`verdict must be one of ${VERDICTS.join(", ")}`);
  if (typeof j.summary !== "string" || !j.summary.trim()) errors.push("summary (2-4 sentences) is required");
  const findings = Array.isArray(j.findings) ? j.findings : (errors.push("findings must be an array"), []);
  const steps = Array.isArray(j.steps) ? j.steps : (errors.push("steps must be an array"), []);

  if (results.gate.status === "failed" && (j.verdict === "pass" || j.verdict === "pass-with-issues"))
    errors.push(`verdict "${j.verdict}" not allowed: the gate failed (scripted checks are facts). Use "fail", or "inconclusive" when every failure is a test bug, environment or flaky`);
  if (results.gate.status === "stopped" && (j.verdict === "pass" || j.verdict === "pass-with-issues"))
    errors.push(`verdict "${j.verdict}" not allowed: a flow was stopped before it finished. Rerun it, or use "inconclusive"`);
  const counted = findings.filter((f, i) => !suppressed.has(i));
  if (counted.some((f) => f?.severity === "blocker") && j.verdict !== "fail") errors.push('a blocker finding requires verdict "fail"');
  if (j.verdict === "pass" && counted.some((f) => f?.severity === "major")) errors.push('verdict "pass" with a major finding: use "pass-with-issues" or "fail"');

  findings.forEach((f, i) => {
    const at = `findings[${i}]${f?.title ? ` "${String(f.title).slice(0, 50)}"` : ""}`;
    if (!SEVERITIES.includes(f?.severity)) errors.push(`${at}: severity must be one of ${SEVERITIES.join(", ")}`);
    if (!CATEGORIES.includes(f?.category)) errors.push(`${at}: category must be one of ${CATEGORIES.join(", ")}`);
    if (!SOURCES.includes(f?.source)) errors.push(`${at}: source must be one of ${SOURCES.join(", ")}`);
    if (!f?.title) errors.push(`${at}: title is required`);
    if (f?.flow != null && !flows.has(f.flow)) errors.push(`${at}: unknown flow "${f.flow}"`);
    if (f?.flow != null && f?.step != null && !stepOf(f.flow, f.step)) errors.push(`${at}: flow ${f.flow} has no step ${f.step}`);
    for (const e of f?.evidence ?? []) if (!existsSync(path.resolve(runDir, e))) errors.push(`${at}: evidence not found in run dir: ${e}`);
  });
  steps.forEach((s, i) => {
    if (!stepOf(s?.flow, s?.step)) errors.push(`steps[${i}]: unknown step ${s?.flow} #${s?.step}`);
    if (!STEP_VERDICTS.includes(s?.verdict)) errors.push(`steps[${i}]: verdict must be one of ${STEP_VERDICTS.join(", ")}`);
    if (s?.matches_spec !== undefined) {
      if (!MATCHES_SPEC.includes(s.matches_spec)) errors.push(`steps[${i}]: matches_spec must be "yes" or "no"`);
      if (typeof s.spec_reason !== "string" || !s.spec_reason.trim()) errors.push(`steps[${i}]: matches_spec needs a one-line spec_reason (what the screenshot shows against the spec step)`);
    }
  });

  // Intent review: a passing run proves nothing if the script didn't do what the spec describes.
  const passing = j.verdict === "pass" || j.verdict === "pass-with-issues";
  const mismatched = steps.filter((s) => s?.matches_spec === "no");
  if (passing && mismatched.length)
    errors.push(`verdict "${j.verdict}" not allowed: ${mismatched.map((s) => `${s.flow} #${s.step}`).join(", ")} ${mismatched.length > 1 ? "don't" : "doesn't"} match the flow spec (matches_spec: "no"). That's a script bug: triage it \`test-bug\` and list the flow as "needs rebuild" (rebuild it in a separate pass, AGENTS.md section C, then run again)`);
  for (const f of results.flows) {
    if (f.status !== "passed") continue;
    const unchecked = f.steps.filter((s) => !MATCHES_SPEC.includes(steps.find((x) => x?.flow === f.id && x?.step === s.index)?.matches_spec));
    if (!unchecked.length) continue;
    const msg = `passed flow ${f.id}: step${unchecked.length > 1 ? "s" : ""} ${unchecked.map((s) => `#${s.index}`).join(", ")} ${unchecked.length > 1 ? "have" : "has"} no matches_spec (intent review: walk the screenshots against the spec steps)`;
    if (passing) errors.push(`verdict "${j.verdict}" not allowed: ${msg}`);
    else warnings.push(msg);
  }

  for (const f of results.flows) {
    for (const s of f.steps) {
      if (s.status === "failed" && !findings.some((x) => x.flow === f.id && x.step === s.index))
        warnings.push(`failed step ${f.id} #${s.index} "${s.name}" has no finding (triage it)`);
      if (s.screenshot && !steps.some((x) => x.flow === f.id && x.step === s.index)) warnings.push(`step ${f.id} #${s.index} was not judged`);
    }
    if ((f.status === "failed" || f.status === "error") && !f.steps.some((s) => s.status === "failed") && !findings.some((x) => x.flow === f.id))
      warnings.push(`flow ${f.id} ${f.status} with no finding (triage it)`);
  }
  return { errors, warnings };
}

export function buildReport(runDir, { quiet = false } = {}) {
  const results = JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8"));
  const jPath = path.join(runDir, "judgments.json");
  let judgments = null;
  let errors = [];
  let warnings = [];
  if (existsSync(jPath)) {
    try {
      judgments = JSON.parse(readFileSync(jPath, "utf8"));
    } catch (e) {
      errors.push(`judgments.json is not valid JSON: ${e.message}`);
    }
  } else if (!quiet) warnings.push("no judgments.json yet: the report shows scripted results only");

  // Decisions (qa-assist/knowledge/decisions): the user's rulings, applied before the verdict rules.
  const qaDir = qaDirOfRun(runDir);
  const all = qaDir ? loadDecisions(qaDir) : [];
  const ruled = judgments && Array.isArray(judgments.findings) ? ruleFindings(all, judgments.findings, results) : [];
  if (judgments && !errors.length) {
    const suppressed = new Set(ruled.flatMap((r, i) => (r?.suppressed ? [i] : [])));
    ({ errors, warnings } = validateJudgments(judgments, results, runDir, { suppressed }));
  }
  warnings.push(...frozenWarnings(results.run));
  for (const d of all.filter((x) => x.error)) warnings.push(`decision ${d.rel} is ignored: ${d.error}`);
  const decisions = { all, ruled };

  // Bug ledger (qa-assist/knowledge/bugs): updated once the judgments validate; build runs never touch it.
  let ledger = null;
  if (judgments && !errors.length) {
    markDecisions(path.join(runDir, "judgments.json"), judgments, ruled);
    const skip = ledgerSkipReason(results.run);
    if (skip) warnings.push(`${skip}: the bug ledger (knowledge/bugs) was not updated`);
    else if (qaDir) {
      const decided = new Map(ruled.filter((r) => r && WONTFIX_KINDS.has(r.decision.meta.kind)).map((r) => [r.fingerprint, r.decision.id]));
      ledger = updateLedger({ qaDir, runDir, results, judgments, decided });
      updateMarkdown(path.join(runDir, "report.md"), (md) => withLedgerBlock(md, ledgerMarkdown(ledger, judgments.findings)));
    }
  }
  // The decisions block: always in report.md / summary.md once there are decisions, so nothing disappears silently.
  if (all.length || judgments?.findings?.some?.((f) => f?.suppressed || f?.decision)) {
    const block = decisionsMarkdown(errors.length ? [] : ruled, judgments?.findings ?? [], all);
    for (const name of ["report.md", "summary.md"]) updateMarkdown(path.join(runDir, name), (md) => withBlock(md, block, "decisions"));
  }

  const prevJ = results.run.previousRun ? readJson(path.join(runDir, "..", results.run.previousRun, "judgments.json")) : null;
  const prevKeys = new Set((prevJ?.findings ?? []).map(findingKey));
  writeFileSync(path.join(runDir, "report.html"), html(results, errors.length ? null : judgments, { prevKeys, hasPrev: !!prevJ, errors, ledger, decisions: { all, ruled: errors.length ? [] : ruled } }));
  return { errors, warnings, ledger, decisions };
}

function updateMarkdown(file, edit) {
  if (!existsSync(file)) return;
  const md = readFileSync(file, "utf8");
  const next = edit(md);
  if (next !== md) writeFileSync(file, next);
}

/**
 * Write the CLI-owned decision fields into judgments.json: `suppressed: <id>` on a finding an active decision
 * accepts, `decision: <id>` on a failed check one matches (shown, never suppressed). Stale ones are removed.
 */
function markDecisions(file, j, ruled) {
  const before = JSON.stringify(j.findings);
  j.findings.forEach((f, i) => {
    if (!f || typeof f !== "object") return;
    delete f.suppressed;
    delete f.decision;
    const r = ruled[i];
    if (r?.suppressed) f.suppressed = r.decision.id;
    else if (r) f.decision = r.decision.id;
  });
  if (JSON.stringify(j.findings) !== before) writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
}

/** Why a run isn't frozen (a reuse switch, scripts changed mid-run, or unbuilt scripts ran). Old runs: none. */
export function frozenWarnings(run) {
  if (run?.frozen !== false) return [];
  const out = [];
  if (run.reuse) out.push(`build run (reused state): ${reuseSwitches(run)} skipped the steps that create it; not a QA result (the final recorded run goes without it)`);
  if (run.changedDuringRun?.length) out.push(`scripts changed during the run: ${run.changedDuringRun.join(", ")}; these results may not come from the saved scripts (run again)`);
  const ran = (run.unbuilt ?? []).filter((u) => !u.skipped);
  if (ran.length) out.push(`not a frozen run: ran scripts that aren't built: ${ran.map((u) => `${u.id} (${u.state})`).join(", ")}`);
  return out;
}

/** "QA_REUSE_DECK=abc" for the reuse switches a build run was given with --env. */
export function reuseSwitches(run) {
  return Object.entries(run?.env ?? {}).filter(([k]) => k.startsWith("QA_REUSE_")).map(([k, v]) => `${k}=${v}`).join(" ");
}

/** The last line of a run's summary and report when a QA run skipped unbuilt flows; null otherwise. */
export function notBuiltLine(run) {
  const ids = run?.notBuilt ?? [];
  return ids.length ? `Not built: ${ids.join(", ")}. Say "build scripts" to build them.` : null;
}

/** "3 passed, 1 failed, 2 skipped (2 not built), 1 stopped" */
export function gateCounts(g) {
  return `${g.passed} passed, ${g.failed} failed, ${g.skipped} skipped${g.unbuilt ? ` (${g.unbuilt} not built${g.strict ? ", --strict: fails the gate" : ""})` : ""}${g.stopped ? `, ${g.stopped} stopped` : ""}`;
}

const findingKey = (f) => `${f.flow ?? ""}|${String(f.title ?? "").toLowerCase().replace(/\s+/g, " ").trim()}`;

// ------------------------------------------------------------------ html

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const sec = (ms) => (ms == null ? "–" : ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${(ms / 1000).toFixed(1)}s`);
/** One line: total wall-clock time, app start, restarts and each flow that ran. */
export function timingLine(t) {
  const flows = t.flows.filter((f) => f.status !== "skipped").map((f) => `${f.id} ${sec(f.ms)}`);
  return `${sec(t.totalMs)} total${t.appStartMs != null ? ` · app start ${sec(t.appStartMs)}` : ""}${t.restartsMs ? ` · restarts ${sec(t.restartsMs)}` : ""}${flows.length ? ` · ${flows.join(" · ")}` : ""}`;
}
const VERDICT_LABEL = { pass: "Pass", "pass-with-issues": "Pass with issues", fail: "Fail", inconclusive: "Inconclusive" };
const VERDICT_TONE = { pass: "ok", "pass-with-issues": "warn", fail: "bad", inconclusive: "neutral" };
const SOURCE_LABEL = { check: "scripted check failed", agent: "agent-judged", network: "from captured requests", console: "from console errors" };
const SEV_TONE = { blocker: "bad", major: "warn", minor: "neutral", info: "neutral" };

function html(r, j, { prevKeys, hasPrev, errors, ledger, decisions }) {
  const run = r.run;
  const allSteps = r.flows.flatMap((f) => f.steps.map((s) => ({ f, s })));
  const slowest = allSteps.reduce((a, b) => (!a || b.s.ms > a.s.ms ? b : a), null);
  const stepJ = new Map((j?.steps ?? []).map((s) => [`${s.flow}#${s.step}`, s]));
  const ledgerOf = new Map((j?.findings ?? []).map((f, i) => [f, ledger?.findings[i] ?? null]));
  const ruleOf = new Map((j?.findings ?? []).map((f, i) => [f, decisions.ruled[i] ?? null]));
  const bySeverity = (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity);
  // Findings an active decision accepts leave the findings list and its tally; failed checks never do.
  const findings = (j?.findings ?? []).filter((f) => !ruleOf.get(f)?.suppressed).sort(bySeverity);
  const accepted = (j?.findings ?? []).filter((f) => ruleOf.get(f)?.suppressed).sort(bySeverity);
  const sevCount = (s) => findings.filter((f) => f.severity === s).length;
  const verdict = j?.verdict;
  const badge = verdict
    ? `<span class="pill big ${VERDICT_TONE[verdict]}">${VERDICT_LABEL[verdict]}</span>`
    : `<span class="pill big ${r.gate.status === "passed" ? "neutral" : "bad"}">${r.gate.status === "passed" ? "Checks passed · not judged yet" : r.gate.status === "stopped" ? "Run stopped · not judged yet" : "Checks failed · not judged yet"}</span>`;
  const isNew = (f) => hasPrev && !prevKeys.has(findingKey(f));
  const LEDGER_TONE = { new: "accent", recurring: "neutral", regressed: "bad" };
  // With a ledger, its status is the pill (test-bug / environment findings get none); without one, "New" vs the last run.
  const ledgerPill = (x) =>
    !ledger ? null : x ? `<span class="pill ${LEDGER_TONE[x.status]}" title="${esc(x.file)}">${LEDGER_LABEL[x.status]}${x.status === "recurring" && x.seenCount > 1 ? ` ×${x.seenCount}` : ""}</span>` : "";
  const fixedBox = ledger?.fixed.length
    ? `<div class="card"><div class="head"><b>Fixed since last run</b><span class="lbl small">bug ledger: knowledge/bugs</span></div>${ledger.fixed
        .map((b) => `<div class="row"><span class="pill ok">Fixed</span><div class="grow"><div>${esc(b.title)}</div><div class="lbl small">${esc([b.flows.join(", "), b.file].filter(Boolean).join(" · "))}</div></div></div>`)
        .join("")}</div>`
    : "";

  const card = (label, value, sub = "") => `<div class="metric"><div class="lbl">${label}</div><div class="val">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
  const metrics = [
    card("Scripted checks", `${r.gate.passed} / ${r.gate.total}`, r.gate.status === "passed" ? `<span class="t-ok">gate green</span>` : `<span class="t-bad">gate red${r.gate.appFailed ? " · app down" : r.gate.status === "stopped" ? " · stopped" : ""}</span>`),
    j
      ? card("Findings", `${sevCount("blocker")} · ${sevCount("major")} · ${sevCount("minor")}`, `blocker · major · minor · ${accepted.length} accepted by decisions`)
      : card("Findings", "–", "waiting for the agent"),
    ledger
      ? card("Vs last run", `+${ledger.counts.new}`, `new · ${ledger.counts.recurring} recurring · ${ledger.counts.regressed ? `<span class="t-bad">${ledger.counts.regressed} regressed</span>` : "0 regressed"} · <span class="t-ok">${ledger.counts.fixed} fixed</span>`)
      : r.diff
      ? card("Vs last run", `+${r.diff.newFailures.length}`, `new failures · <span class="t-ok">${r.diff.fixed.length} fixed</span>`)
      : card("Vs last run", "–", "first run"),
    slowest ? card("Slowest step", sec(slowest.s.ms), esc(`${slowest.f.id} › ${slowest.s.name}`)) : card("Slowest step", "–"),
  ].join("");

  const decisionNote = (d, shown) =>
    `<div class="small ${shown ? "t-warn" : "lbl"}">${shown ? "Decision (not applied: a failed scripted check is never suppressed, the gate is facts): " : "Decision: "}<b>${esc(d.meta.kind)}</b>${d.meta.expires ? ` until ${esc(d.meta.expires)}` : ""} · ${esc(d.meta.reason ?? "")} · <span class="mono">${esc(d.rel)}</span></div>`;
  const findingRow = (f) => {
    const ev = (f.evidence ?? []).find((e) => /\.(png|jpe?g|webp)$/i.test(e));
    const where = [f.flow && (f.step != null ? `${f.flow} › #${f.step} ${r.flows.find((x) => x.id === f.flow)?.steps.find((s) => s.index === f.step)?.name ?? ""}` : f.flow), f.category, SOURCE_LABEL[f.source]].filter(Boolean).join(" · ");
    const rule = ruleOf.get(f);
    return `<div class="row"><span class="pill ${rule?.suppressed ? "neutral" : SEV_TONE[f.severity]}">${esc(cap(f.severity))}</span>
<div class="grow"><div>${esc(f.title)}</div><div class="lbl small">${esc(where)}</div>${rule ? decisionNote(rule.decision, !rule.suppressed) : ""}${f.detail ? `<details><summary class="lbl small">details</summary><div class="small pre">${esc(f.detail)}</div></details>` : ""}</div>
${ledgerPill(ledgerOf.get(f)) ?? (isNew(f) ? `<span class="pill accent">New</span>` : "")}${ev ? `<img class="thumb" src="${esc(ev)}" alt="evidence" loading="lazy">` : ""}</div>`;
  };
  const findingRows = findings.length
    ? findings.map(findingRow).join("")
    : `<div class="lbl small">${j ? (accepted.length ? "No findings outside the ones accepted by decisions." : "No findings.") : "The agent hasn't judged this run yet. Scripted results are below."}</div>`;
  const acceptedBox = accepted.length
    ? `<div class="card" id="accepted"><div class="head"><b>Accepted by decisions (${accepted.length})</b><span class="lbl small">not counted in the findings or the verdict · knowledge/decisions</span></div>${accepted.map(findingRow).join("")}</div>`
    : "";
  const review = decisions.all.filter((d) => d.expired || d.error);
  const reviewBox = review.length
    ? `<div class="card warnbox" id="decisions-review"><div class="head"><b>Decisions to review (${review.length})</b><span class="lbl small">no longer applied: renew, change or delete them (qa-assist decisions)</span></div>${review
        .map((d) => `<div class="row"><span class="pill warn">${d.error ? "Invalid" : `Expired ${esc(d.meta.expires)}`}</span><div class="grow"><div>${esc(d.meta.title ?? d.id)}</div><div class="lbl small">${esc(d.error ?? `${d.meta.kind} · ${d.meta.reason ?? ""}`)} · <span class="mono">${esc(d.rel)}</span></div></div></div>`)
        .join("")}</div>`
    : "";

  const flowCards = r.flows
    .map((f) => {
      const failedAt = f.steps.find((s) => s.status === "failed");
      const status =
        f.status === "passed" ? `<span class="pill ok">Passed</span>` : f.status === "skipped" ? `<span class="pill neutral">Skipped</span>` : f.status === "stopped" ? `<span class="pill neutral">Stopped</span>` : `<span class="pill bad">${failedAt ? `Failed at step ${failedAt.index}` : f.status === "error" ? "Error" : "Failed"}</span>`;
      const steps = f.steps
        .map((s) => {
          const sj = stepJ.get(`${f.id}#${s.index}`);
          const ic = s.status === "failed" ? `<span class="t-bad">✕</span>` : sj?.verdict === "issue" || sj?.verdict === "fail" ? `<span class="t-warn">!</span>` : s.status === "skipped" ? "–" : `<span class="t-ok">✓</span>`;
          const note = sj?.note ?? (s.status === "failed" ? "Check failed" : sj ? "" : "not judged");
          const sp = typeof s.specStep === "number" ? (f.trace ?? []).find((t) => t.spec === s.specStep) : null;
          const specLine = sp ? `<div class="lbl small">spec ${sp.spec}: ${esc(sp.text)}</div>` : s.specStep === "setup" ? `<div class="lbl small">setup (not a spec step)</div>` : "";
          const match = sj?.matches_spec === "no" ? `<div class="small t-bad">✕ not what the spec says: ${esc(sj.spec_reason)}</div>` : sj?.matches_spec === "yes" ? `<div class="small t-ok" title="${esc(sj.spec_reason)}">matches spec</div>` : "";
          const shots = [s.screenshot, ...s.snaps.map((x) => x.screenshot)].filter(Boolean);
          return `<div class="step"><div class="shotwrap">${shots[0] ? `<img class="shot${s.status === "failed" ? " failed" : ""}" src="${esc(shots[0])}" alt="${esc(s.name)}" loading="lazy">` : `<div class="shot empty">no screenshot</div>`}${shots.length > 1 ? `<span class="more">+${shots.length - 1}</span>` : ""}</div>
<div class="small">${ic} ${s.index} ${esc(s.name)} <span class="lbl">${sec(s.ms)}</span></div>${specLine}<div class="lbl small">${esc(note)}</div>${match}${shots
            .slice(1)
            .map((x) => `<img class="hidden-shot" src="${esc(x)}" alt="extra">`)
            .join("")}</div>`;
        })
        .join("");
      const detail = f.steps
        .filter((s) => s.status === "failed" || s.console.some((m) => m.type === "error") || s.failedRequests.length)
        .map((s) => {
          const lines = [`#${s.index} ${s.name}`];
          if (s.expect) lines.push(`expect: ${s.expect}`);
          if (s.error) lines.push(`error: ${s.error}`);
          for (const m of s.console.filter((m) => m.type === "error").slice(0, 5)) lines.push(`console: ${m.text}`);
          for (const q of s.failedRequests.slice(0, 5)) lines.push(`network: ${q.method ?? ""} ${String(q.url).replace(/\?.*$/, "")} → ${q.status || q.error || "failed"}`);
          return esc(lines.join("\n"));
        })
        .join("\n\n");
      const flowErr = !failedAt && f.error ? esc(`error: ${f.error}`) : "";
      const arts = (f.artifacts ?? []).map((a) => (a.path ? `<a href="${esc(a.path)}">${esc(a.name)}</a>` : `<span class="t-bad">${esc(a.name)}: ${esc(a.error)}</span>`)).join(" · ");
      const load = f.load ? loadTable(f.load) : "";
      return `<div class="card" id="flow-${esc(f.id)}"><div class="head"><div><b>${esc(f.id)}</b> <span class="lbl">· ${esc(f.title)} · ${f.steps.length} steps · ${sec(f.ms)}${f.scriptState && f.scriptState !== "ok" ? ` · script ${esc(f.scriptState)}` : ""}</span></div>${status}</div>
${f.steps.length ? `<div class="steps">${steps}</div>` : ""}${detail || flowErr ? `<pre class="mono">${[detail, flowErr].filter(Boolean).join("\n\n")}</pre>` : ""}${f.errorScreenshot ? `<img class="thumb" src="${esc(f.errorScreenshot)}" alt="flow error">` : ""}${arts ? `<div class="lbl small">Artifacts: ${arts}</div>` : ""}${load}</div>`;
    })
    .join("");

  const net = r.network.length
    ? `<div class="card"><b>Failed requests</b>${r.network
        .slice(0, 15)
        .map((n) => `<div class="row small"><span class="mono">${esc(n.method)} ${esc(n.url)}</span><span class="grow"></span><span class="pill bad">${esc(n.status || n.error || "failed")}</span><span class="lbl">×${n.count}</span></div>`)
        .join("")}</div>`
    : "";
  const notRun = r.notRun.length ? `<div class="card"><b>Not run</b>${r.notRun.map((n) => `<div class="row small">${esc(n.id)} <span class="lbl">${esc(n.reason)}</span></div>`).join("")}</div>` : "";
  const frozenBox = frozenWarnings(run).map((w) => `<div class="card warnbox"><b>${esc(cap(w.split(":")[0]))}</b><div class="small">${esc(w.slice(w.indexOf(":") + 1).trim())}</div></div>`).join("");
  const t = run.timing;
  const timeRow = t ? `<div class="lbl small">Time (wall clock): ${esc(timingLine(t))}${run.frozen ? ` · <span class="t-ok">frozen scripts</span>` : ""}</div>` : "";
  const errBox = errors.length ? `<div class="card warnbox"><b>judgments.json has problems, so it's not shown</b><pre class="mono">${esc(errors.join("\n"))}</pre></div>` : "";
  const nb = notBuiltLine(run);
  const notBuilt = nb ? `<div class="card notbuilt"><b>${esc(nb)}</b></div>` : "";

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${run.reuse ? "Build run (reused state)" : "QA report"}: ${esc(run.repo)} ${esc(run.id)}</title><style>${CSS}</style></head><body><main>
<div class="card"><div class="head"><div><div class="h1">${run.reuse ? "Build run (reused state)" : "QA report"}: ${esc(run.repo)}</div>
<div class="lbl">${esc(run.branch ?? "")}${run.sha ? ` @ ${esc(run.sha.slice(0, 7))}` : ""}${run.dirty ? " (uncommitted changes)" : ""} · ${esc(new Date(run.startedAt).toLocaleString())} · ${sec(run.durationMs)} · ${esc(run.mode)}${j?.judgedBy ? ` · judged by ${esc(j.judgedBy)}` : ""}</div></div>${badge}</div>
<div class="metrics">${metrics}</div>${timeRow}</div>
${frozenBox}${errBox}${j?.summary ? `<div class="card"><div class="lbl">Agent summary</div><div class="voice">${esc(j.summary)}</div></div>` : ""}
<div class="card"><div class="head"><b>Findings</b><span class="lbl small">sorted by severity${j ? ` · ${accepted.length} accepted by decisions${accepted.length ? ` (<a href="#accepted">below</a>)` : ""}` : ""}</span></div>${findingRows}</div>
${acceptedBox}${reviewBox}${fixedBox}${flowCards}${net}${notRun}${notBuilt}
<div class="lbl small foot">${esc(run.id)} · results.json · judgments.json · review.md · summary.md · qa-assist ${esc(run.tool)} · ${esc(run.k6 ?? "")}</div>
</main><dialog id="lb"><img id="lbimg" alt=""><div id="lbcap" class="lbl small"></div></dialog>
<script>const d=document.getElementById("lb"),i=document.getElementById("lbimg"),c=document.getElementById("lbcap");
document.querySelectorAll("img.shot,img.thumb,img.hidden-shot").forEach(el=>el.addEventListener("click",()=>{i.src=el.src;c.textContent=el.getAttribute("src");d.showModal()}));
document.querySelectorAll(".more").forEach(el=>el.addEventListener("click",()=>{const h=el.closest(".step").querySelector(".hidden-shot");if(h)h.click()}));
d.addEventListener("click",()=>d.close());</script></body></html>`;
}

function loadTable(l) {
  const v = (m, unit = "ms") => (m == null ? "–" : unit === "ms" ? `${Math.round(m)} ms` : Number(m).toFixed(3));
  const row = (k, unit) => (l[k] ? `<tr><td>${k}</td><td>${v(l[k].p75, unit)}</td><td>${v(l[k].p95, unit)}</td><td>${v(l[k].max, unit)}</td></tr>` : "");
  return `<table class="load"><tr><th>Load (${l.vus ?? "?"} VUs, ${l.iterations ?? "?"} iterations${l.checks ? `, checks ${Math.round(l.checks.rate * 100)}%` : ""})</th><th>p75</th><th>p95</th><th>max</th></tr>${row("LCP")}${row("FCP")}${row("INP")}${row("TTFB")}${row("CLS", "")}${row("iteration")}</table>`;
}

const cap = (s) => String(s ?? "").charAt(0).toUpperCase() + String(s ?? "").slice(1);

const CSS = `
:root{--bg:#f7f7f5;--card:#fff;--text:#1f1f1d;--muted:#6b6a66;--border:rgba(0,0,0,.09);--neutral:#efeee9;
--ok-bg:#eaf3de;--ok:#3b6d11;--bad-bg:#fcebeb;--bad:#a32d2d;--warn-bg:#faeeda;--warn:#854f0b;--acc-bg:#e6f1fb;--acc:#185fa5;--radius:8px}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1f1f1e;--text:#ecebe6;--muted:#9c9a93;--border:rgba(255,255,255,.08);--neutral:#2a2a28;
--ok-bg:#27500a;--ok:#c0dd97;--bad-bg:#501313;--bad:#f7c1c1;--warn-bg:#412402;--warn:#fac775;--acc-bg:#0c447c;--acc:#b5d4f4}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px}.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px 20px;margin-bottom:12px}
.head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:8px}.h1{font-size:20px;font-weight:500}
.lbl{color:var(--muted);font-size:13px}.small{font-size:12px}.grow{flex:1;min-width:0}.mono,pre{font-family:ui-monospace,Menlo,monospace;font-size:12px}
pre.mono{background:var(--neutral);border-radius:var(--radius);padding:10px 12px;white-space:pre-wrap;color:var(--muted);margin:12px 0 0}
.pre{white-space:pre-wrap}.pill{font-size:12px;padding:2px 8px;border-radius:var(--radius);white-space:nowrap}.pill.big{font-size:14px;padding:4px 12px}
.ok{background:var(--ok-bg);color:var(--ok)}.bad{background:var(--bad-bg);color:var(--bad)}.warn{background:var(--warn-bg);color:var(--warn)}
.neutral{background:var(--neutral);color:var(--muted)}.accent{background:var(--acc-bg);color:var(--acc)}.t-ok{color:var(--ok)}.t-bad{color:var(--bad)}.t-warn{color:var(--warn)}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-top:8px}.metric{background:var(--neutral);border-radius:var(--radius);padding:10px 12px}
.metric .val{font-size:20px;font-weight:500}.metric .sub{font-size:12px;color:var(--muted)}
.voice{font-family:Georgia,"Times New Roman",serif;font-size:16px;line-height:1.6;margin-top:4px}
.row{display:flex;gap:12px;align-items:center;padding:10px 0;border-top:1px solid var(--border)}
.thumb{width:96px;aspect-ratio:16/10;object-fit:cover;object-position:top;border-radius:6px;border:1px solid var(--border);cursor:zoom-in}
.steps{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}
.shotwrap{position:relative}.shot{width:100%;aspect-ratio:16/10;object-fit:cover;object-position:top;border-radius:6px;border:1px solid var(--border);cursor:zoom-in;display:block;background:var(--neutral)}
.shot.failed{outline:2px solid var(--bad)}.shot.empty{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:12px;cursor:default}
.more{position:absolute;right:6px;bottom:6px;background:var(--card);border-radius:6px;font-size:11px;padding:1px 6px;cursor:pointer}.hidden-shot{display:none}
.step .small{margin-top:4px}details summary{cursor:pointer}.warnbox{border-color:var(--warn)}
table.load{margin-top:12px;border-collapse:collapse;font-size:13px;width:100%}table.load td,table.load th{text-align:left;padding:4px 8px;border-top:1px solid var(--border)}
table.load th{font-weight:500}.foot{padding:4px}a{color:var(--acc)}
dialog{border:none;border-radius:12px;padding:8px;max-width:95vw;max-height:95vh;background:var(--card)}dialog::backdrop{background:rgba(0,0,0,.6)}
dialog img{max-width:92vw;max-height:85vh;display:block}
@media (max-width:700px){.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}`;
