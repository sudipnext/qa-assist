// report.html (self-contained page next to its screenshots) + judgments.json validation.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { c, consoleText, parseArgs, readJson, readText, resolveRunDir, UsageError, writeFileSafe } from "./util.mjs";
import { budgetText } from "./budgets.mjs";
import { FAVICON, MARK_SVG, PRODUCT, TAGLINE } from "./brand.mjs";
import { bugSeverity, CATEGORIES, cleaner, LEDGER_LABEL, ledgerLine, ledgerMarkdown, ledgerSkipReason, loadBugs, qaDirOfRun, seenElsewhere, updateLedger, withBlock, withLedger, withLedgerBlock } from "./knowledge.mjs";
import { MODES } from "./modes.mjs";
import { PRIORITY_TEXT, triageOf } from "./triage.mjs";
import { contradicts, decisionsLine, decisionsMarkdown, loadDecisions, reviewLines, ruleFindings, WONTFIX_KINDS } from "./decisions.mjs";

export const VERDICTS = ["pass", "pass-with-issues", "fail", "inconclusive"];
export const SEVERITIES = ["blocker", "major", "minor", "info"];
export const SOURCES = ["check", "agent", "network", "console"];
const STEP_VERDICTS = ["ok", "issue", "fail", "not-viewed"];
const MATCHES_SPEC = ["yes", "no"];
export const CONFIDENCE = ["high", "medium", "low"];
export const CHECK_RESULTS = ["pass", "issue", "fail", "not-tested"];
/** The in-depth fields a finding may carry (all optional): plain strings, `repro` a list of steps. */
const DEPTH_FIELDS = ["impact", "expected", "actual", "cause", "fix"];

export const REPORT_HELP = `qagaze report [run]
qagaze report --draft [run] [--force]

Validate <run>/judgments.json (written by the agent), rebuild <run>/report.html and update the bug
ledger in qagaze/knowledge/bugs (new, recurring, regressed, fixed). An open bug a scripted check found is
fixed when its own step (or crawled page) passes again, whatever else failed; any other, and any flaky
one, when the agent looked and put its id in \`fixed\`. Both only count in a run like the one that saw it
(same --env, same site) that got to that step or page.
Findings an active decision in qagaze/knowledge/decisions matches get \`suppressed: <decision id>\`
in judgments.json and move to "Accepted by decisions": they don't count toward the findings or the
verdict. A failed scripted check is never suppressed (the gate is facts); it gets \`decision: <id>\`.
<run> is a run id, a path to a run dir, or latest (the default). Exit 2 if judgments.json is invalid.

  --draft   write <run>/judgments.json to fill in: every step to judge (the ones the script skipped
            need no judgment), its verdict empty, and the open bugs of those flows and of no flow
            (\`openBugs\`, a reminder: \`closes\` says which close by themselves; move the ids of the
            others you found gone to \`fixed\`). It isn't valid until every step is judged
  --force   with --draft: replace a judgments.json that's already there`;

export function cmdReport(argv) {
  const args = parseArgs(argv, { help: "bool", open: "bool", draft: "bool", force: "bool" }, { max: 1 });
  if (args.help) return console.log(REPORT_HELP), 0;
  if (args.force && !args.draft) throw new UsageError("--force goes with --draft");
  const runDir = resolveRunDir(args._[0]);
  if (args.draft) return draftJudgments(runDir, args.force);
  const qaDir = qaDirOfRun(runDir);
  const { errors, warnings, ledger, decisions } = qaDir ? withLedger(qaDir, () => buildReport(runDir)) : buildReport(runDir);
  for (const w of warnings) console.log(c.yellow(`warning: ${w}`));
  for (const e of errors) console.log(c.red(`error: ${e}`));
  if (ledger) console.log(`bug ledger: ${ledgerLine(ledger)} (qagaze bugs)`);
  if (decisions?.all.length) {
    console.log(`decisions: ${decisionsLine(decisions.ruled, decisions.all)} (qagaze decisions)`);
    for (const x of reviewLines(decisions.all)) console.log(c.yellow(`decision to review: ${x.replace(/`/g, "")}`));
  }
  console.log(`report: ${path.join(runDir, "report.html")}`);
  const nb = notBuiltLine(JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8")).run);
  if (nb) console.log(nb);
  return errors.length ? 2 : 0;
}

export { resolveRunDir };

/** `qagaze report --draft`: a judgments.json in the shape validateJudgments wants, with the verdicts left empty. */
function draftJudgments(runDir, force) {
  const file = path.join(runDir, "judgments.json");
  if (existsSync(file) && !force) throw new UsageError(`${file} is already there: edit it, or start over with --force`);
  const results = JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8"));
  const ran = results.flows.filter((f) => f.status !== "skipped");
  const steps = ran.flatMap((f) =>
    judgedSteps(f).map((s) => ({ flow: f.id, step: s.index, name: s.name, screenshot: s.screenshot, verdict: "", note: "", ...(needsSpecMatch(f, results) ? { matches_spec: "", spec_reason: "" } : {}) })),
  );
  const skipped = ran.flatMap((f) => f.steps.filter((s) => s.status === "skipped").map((s) => `${f.id} #${s.index}`));
  const qaDir = qaDirOfRun(runDir);
  const ids = new Set(ran.map((f) => f.id));
  const closes = (m) => {
    const elsewhere = seenElsewhere(m, results.run);
    return elsewhere ? `not in this run: it was ${elsewhere}` : m.source === "check" ? "by itself, when its check passes" : "when its id is in `fixed`";
  };
  const openBugs = (qaDir ? [...loadBugs(qaDir).values()] : [])
    .filter((b) => (b.meta.status === "open" || b.meta.status === "regressed") && (!b.meta.flows?.length || b.meta.flows.some((id) => ids.has(id))))
    .map((b) => ({ id: b.id, title: b.meta.title, severity: bugSeverity(b.meta), flows: b.meta.flows ?? [], closes: closes(b.meta) }));
  writeFileSafe(file, JSON.stringify({ judgedBy: "", verdict: "", summary: "", steps, findings: [], checklist: [], fixed: [], openBugs }, null, 2) + "\n");
  console.log(`draft: ${file}`);
  console.log(`${plural(steps.length, "step")} to judge: look at every screenshot (review.md), fill in the verdicts, then run \`qagaze report\``);
  if (skipped.length) console.log(`skipped by the script, nothing to judge: ${skipped.join(", ")}`);
  if (openBugs.length) console.log(`open bugs to look for, and when each closes:\n${openBugs.map((b) => `  ${b.id}  ${b.title} (${b.flows.join(", ") || "no flow"}): ${b.closes}`).join("\n")}`);
  return 0;
}

const isObject = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const isStrings = (x) => Array.isArray(x) && x.every((s) => typeof s === "string");
/** The steps to judge: one the script skipped has nothing to look at. */
const judgedSteps = (f) => f.steps.filter((s) => s.status !== "skipped");
/** Intent review: every step of a passed flow is compared with its spec. A crawl has no spec to match. */
const needsSpecMatch = (f, results) => f.status === "passed" && (results.run?.kind !== "crawl" || !!f.spec);

/**
 * Check the agent's judgments against the run. Returns { errors, warnings }. `suppressed`: indexes of findings
 * an active decision accepts; they don't push the verdict (the gate rules still apply in full). `severities`:
 * index -> the severity a person set (qagaze triage). The agent's verdict must fit the findings, but a person's
 * call never makes it invalid: only a severity both agree on is an error, the rest is a warning to re-judge.
 */
export function validateJudgments(j, results, runDir, { suppressed = new Set(), severities = new Map() } = {}) {
  const errors = [];
  const warnings = [];
  const flows = new Map(results.flows.map((f) => [f.id, f]));
  const stepOf = (flow, step) => flows.get(flow)?.steps.find((s) => s.index === step);
  if (!isObject(j)) return { errors: ["judgments.json is not a JSON object"], warnings };
  if (!VERDICTS.includes(j.verdict)) errors.push(`verdict must be one of ${VERDICTS.join(", ")}`);
  if (typeof j.summary !== "string" || !j.summary.trim()) errors.push("summary (2-4 sentences) is required");
  const findings = Array.isArray(j.findings) ? j.findings : (errors.push("findings must be an array"), []);
  const steps = Array.isArray(j.steps) ? j.steps : (errors.push("steps must be an array"), []);

  if (results.gate.status === "failed" && (j.verdict === "pass" || j.verdict === "pass-with-issues"))
    errors.push(`verdict "${j.verdict}" not allowed: the gate failed (scripted checks are facts). Use "fail", or "inconclusive" when every failure is a test bug, environment or flaky`);
  if (results.gate.status === "stopped" && (j.verdict === "pass" || j.verdict === "pass-with-issues"))
    errors.push(`verdict "${j.verdict}" not allowed: the run was stopped before it finished. Run it again, or use "inconclusive"`);
  if (nothingRan(results) && (j.verdict === "pass" || j.verdict === "pass-with-issues"))
    errors.push(`verdict "${j.verdict}" not allowed: every flow was skipped, so nothing was tested. Use "inconclusive"`);
  const counted = findings.map((f, i) => ({ agent: f?.severity, now: severities.get(i) ?? f?.severity, i })).filter((x) => !suppressed.has(x.i));
  const agreed = (s) => counted.some((x) => x.agent === s && x.now === s);
  const now = (s) => counted.some((x) => x.now === s);
  if (agreed("blocker") && j.verdict !== "fail") errors.push('a blocker finding requires verdict "fail"');
  else if (now("blocker") && j.verdict !== "fail") warnings.push('a person set a finding to blocker: the verdict should be "fail" (edit judgments.json and run `qagaze report` again)');
  if (j.verdict === "pass" && agreed("major")) errors.push('verdict "pass" with a major finding: use "pass-with-issues" or "fail"');
  else if (j.verdict === "pass" && now("major")) warnings.push('a person set a finding to major: the verdict should be "pass-with-issues" or "fail" (edit judgments.json and run `qagaze report` again)');
  else if (j.verdict === "pass" && now("minor")) warnings.push('verdict "pass" with a minor finding: use "pass-with-issues" (edit judgments.json and run `qagaze report` again)');
  if (j.verdict === "fail" && results.gate.status === "passed" && counted.some((x) => x.agent === "blocker") && !now("blocker"))
    warnings.push('a person lowered the blocker and the gate passed: the verdict can be "pass-with-issues" now (edit judgments.json and run `qagaze report` again)');

  // Bad entries are reported and left in place: `suppressed` and `severities` go by position.
  const stepNumber = (at, x) => typeof x === "number" || (errors.push(`${at}: step must be a number, got ${JSON.stringify(x)}`), false);
  findings.forEach((f, i) => {
    if (!isObject(f)) return errors.push(`findings[${i}]: must be an object`);
    const at = `findings[${i}]${f.title ? ` "${String(f.title).slice(0, 50)}"` : ""}`;
    // decide and triage take the first finding with an id, so two of them would rule on the wrong one.
    if (f.id != null && findings.findIndex((x) => x?.id != null && String(x.id) === String(f.id)) !== i) errors.push(`${at}: id "${f.id}" is used twice: give every finding its own id`);
    if (!SEVERITIES.includes(f.severity)) errors.push(`${at}: severity must be one of ${SEVERITIES.join(", ")}`);
    if (!CATEGORIES.includes(f.category)) errors.push(`${at}: category must be one of ${CATEGORIES.join(", ")}`);
    if (!SOURCES.includes(f.source)) errors.push(`${at}: source must be one of ${SOURCES.join(", ")}`);
    if (!f.title) errors.push(`${at}: title is required`);
    if (f.flow != null && !flows.has(f.flow)) errors.push(`${at}: unknown flow "${f.flow}"`);
    else if (f.flow != null && f.step != null && stepNumber(at, f.step) && !stepOf(f.flow, f.step)) errors.push(`${at}: flow ${f.flow} has no step ${f.step}`);
    if (f.alsoAt != null && !(Array.isArray(f.alsoAt) && f.alsoAt.every((x) => stepOf(x?.flow, x?.step)))) errors.push(`${at}: alsoAt must be a list of { "flow": "<id>", "step": <number> }, steps of this run`);
    if (f.evidence != null && !isStrings(f.evidence)) errors.push(`${at}: evidence must be a list of paths (strings) relative to the run dir`);
    else for (const e of f.evidence ?? []) if (!existsSync(path.resolve(runDir, e))) errors.push(`${at}: evidence not found in run dir: ${e}`);
    for (const k of [...DEPTH_FIELDS, "assertion"]) if (f[k] != null && typeof f[k] !== "string") errors.push(`${at}: ${k} must be a string`);
    if (f.repro != null && !isStrings(f.repro)) errors.push(`${at}: repro must be a list of steps (strings)`);
    if (f.confidence != null && !CONFIDENCE.includes(f.confidence)) errors.push(`${at}: confidence must be one of ${CONFIDENCE.join(", ")}`);
    const real = !["test-bug", "environment", "flaky"].includes(f.category);
    if (real && (f.severity === "blocker" || f.severity === "major")) {
      const missing = ["impact", "expected", "actual"].filter((k) => !f[k]);
      if (missing.length) warnings.push(`${at}: a ${f.severity} finding needs the analysis a developer acts on: add ${missing.join(", ")}`);
    }
  });
  const ids = new Set(findings.map((f) => f?.id).filter(Boolean));
  if (j.fixed != null && !(isStrings(j.fixed) && j.fixed.every((x) => /^[0-9a-f]{12}$/.test(x)))) errors.push("fixed must be a list of bug ids (12 characters, as `qagaze bugs` prints them)");
  if (j.checklist != null && !Array.isArray(j.checklist)) errors.push("checklist must be an array");
  (Array.isArray(j.checklist) ? j.checklist : []).forEach((x, i) => {
    const at = `checklist[${i}]`;
    if (!x?.area || !x?.check) errors.push(`${at}: area and check are required`);
    if (!CHECK_RESULTS.includes(x?.result)) errors.push(`${at}: result must be one of ${CHECK_RESULTS.join(", ")}`);
    if (x?.finding != null && !ids.has(x.finding)) errors.push(`${at}: finding "${x.finding}" isn't a finding id`);
    if ((x?.result === "issue" || x?.result === "fail") && !x?.finding) warnings.push(`${at}: an ${x.result} should name its finding id`);
    if (x?.result === "not-tested" && !x?.note) warnings.push(`${at}: not-tested needs a note saying why`);
  });
  // What `qagaze report --draft` left to fill in: one line, not one per step.
  const empty = steps.filter((s) => s?.verdict === "");
  if (empty.length) errors.push(`${empty.length} step${empty.length > 1 ? "s" : ""} not judged yet (the verdict is empty): ${empty.map((s) => `${s.flow} #${s.step}`).join(", ")}. Look at each screenshot and fill in ${STEP_VERDICTS.join(", ")}`);
  steps.forEach((s, i) => {
    if (!isObject(s)) return errors.push(`steps[${i}]: must be an object`);
    if (stepNumber(`steps[${i}]`, s.step) && !stepOf(s.flow, s.step)) errors.push(`steps[${i}]: unknown step ${s.flow} #${s.step}`);
    if (s.verdict !== "" && !STEP_VERDICTS.includes(s.verdict)) errors.push(`steps[${i}]: verdict must be one of ${STEP_VERDICTS.join(", ")}`);
    if (s.matches_spec !== undefined && s.matches_spec !== "") {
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
    if (!needsSpecMatch(f, results)) continue;
    const unchecked = judgedSteps(f).filter((s) => !MATCHES_SPEC.includes(steps.find((x) => x?.flow === f.id && x?.step === s.index)?.matches_spec));
    if (!unchecked.length) continue;
    const msg = `passed flow ${f.id}: step${unchecked.length > 1 ? "s" : ""} ${unchecked.map((s) => `#${s.index}`).join(", ")} ${unchecked.length > 1 ? "have" : "has"} no matches_spec (intent review: walk the screenshots against the spec steps)`;
    if (passing) errors.push(`verdict "${j.verdict}" not allowed: ${msg}`);
    else warnings.push(msg);
  }

  const triaged = (flow, step) => findings.some((x) => [x, ...(Array.isArray(x?.alsoAt) ? x.alsoAt : [])].some((at) => at?.flow === flow && at?.step === step));
  for (const f of results.flows) {
    for (const s of f.steps) {
      if (s.status === "failed" && passing) errors.push(`verdict "${j.verdict}" not allowed: step ${f.id} #${s.index} failed`);
      if (s.status === "failed" && !triaged(f.id, s.index))
        warnings.push(`failed step ${f.id} #${s.index} "${s.name}" has no finding (triage it)`);
      if (s.screenshot && !steps.some((x) => x?.flow === f.id && x?.step === s.index)) warnings.push(`step ${f.id} #${s.index} was not judged`);
    }
    if ((f.status === "failed" || f.status === "error") && !f.steps.some((s) => s.status === "failed") && !findings.some((x) => x?.flow === f.id))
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
      judgments = JSON.parse(readText(jPath));
      if (!isObject(judgments)) {
        judgments = null;
        errors.push("judgments.json is not a JSON object");
      }
    } catch (e) {
      errors.push(`judgments.json is not valid JSON: ${e.message}`);
    }
  } else if (!quiet) warnings.push("no judgments.json yet: the report shows scripted results only (`qagaze report --draft` writes one to fill in)");

  const qaDir = qaDirOfRun(runDir);
  // What the agent wrote may quote a secret it saw. Its own files too: report.md is what people paste elsewhere.
  let redacted = 0;
  if (judgments && qaDir) {
    const { clean, hits } = cleaner(qaDir);
    const written = JSON.stringify(judgments);
    judgments = clean(judgments);
    if (JSON.stringify(judgments) !== written) writeFileSafe(jPath, JSON.stringify(judgments, null, 2) + "\n");
    updateMarkdown(path.join(runDir, "report.md"), clean);
    redacted = hits();
  }

  // Decisions (qagaze/knowledge/decisions): the user's rulings, applied before the verdict rules.
  const all = qaDir ? loadDecisions(qaDir) : [];
  const outside = judgments && !qaDir ? ["the run isn't inside a qagaze/ folder: the bug ledger, triage and decisions were not applied"] : [];
  const ruled = judgments && Array.isArray(judgments.findings) ? ruleFindings(all, judgments.findings, results, qaDir ? loadBugs(qaDir, { archived: true }) : new Map()) : [];
  // Triage (qagaze triage): the team's priority and severity, kept on the ledger's bug files. The
  // report shows the person's severity instead of the agent's; judgments.json keeps the agent's.
  const triage = judgments && qaDir && Array.isArray(judgments.findings) ? triageOf(qaDir, judgments.findings, results) : [];
  if (judgments && !errors.length) {
    const suppressed = new Set(ruled.flatMap((r, i) => (r?.suppressed ? [i] : [])));
    const severities = new Map(triage.flatMap((t, i) => (t?.userSeverity ? [[i, t.userSeverity]] : [])));
    ({ errors, warnings } = validateJudgments(judgments, results, runDir, { suppressed, severities }));
  }
  warnings.push(...outside, ...frozenWarnings(results.run));
  if (redacted) warnings.push(`judgments.json or report.md had a secret value in it (.env.qa or the shell): replaced by [REDACTED] in ${redacted} place${redacted === 1 ? "" : "s"}. Never write one down, the bug ledger is committed`);
  for (const d of all.filter((x) => x.error)) warnings.push(`decision ${d.rel} is ignored: ${d.error}`);
  const decisions = { all, ruled };

  if (judgments && !errors.length) markDecisions(jPath, judgments, ruled);
  const view = judgments && !errors.length ? applyTriage(judgments, triage) : judgments;

  // Bug ledger (qagaze/knowledge/bugs): updated once the judgments validate; build runs never touch it.
  let ledger = null;
  if (judgments && !errors.length) {
    const skip = ledgerSkipReason(results.run);
    if (skip) warnings.push(`${skip}: the bug ledger (knowledge/bugs) was not updated`);
    else if (qaDir) {
      const decided = new Map(ruled.filter((r) => r && WONTFIX_KINDS.has(r.decision.meta.kind)).map((r) => [r.fingerprint, r.decision.id]));
      ledger = updateLedger({ qaDir, runDir, results, judgments, decided });
      warnings.push(...ledger.warnings);
      updateMarkdown(path.join(runDir, "report.md"), (md) => withLedgerBlock(md, ledgerMarkdown(ledger, view.findings)));
    }
  }
  // The decisions block: always in report.md / summary.md once there are decisions, so nothing disappears silently.
  if (all.length || judgments?.findings?.some?.((f) => f?.suppressed || f?.decision)) {
    const block = decisionsMarkdown(errors.length ? [] : ruled, judgments?.findings ?? [], all);
    for (const name of ["report.md", "summary.md"]) updateMarkdown(path.join(runDir, name), (md) => withBlock(md, block, "decisions"));
  }

  const prevJ = results.run.previousRun ? readJson(path.join(runDir, "..", results.run.previousRun, "judgments.json")) : null;
  // The earlier run's judgments may never have passed validation: only the usable findings count.
  const prevKeys = new Set((Array.isArray(prevJ?.findings) ? prevJ.findings : []).filter((f) => f && typeof f === "object").map(findingKey));
  writeFileSync(path.join(runDir, "report.html"), html(results, errors.length ? null : view, { prevKeys, hasPrev: !!prevJ, errors, ledger, decisions: { all, ruled: errors.length ? [] : ruled } }));
  return { errors, warnings, ledger, decisions };
}

function updateMarkdown(file, edit) {
  if (!existsSync(file)) return;
  const md = readFileSync(file, "utf8");
  const next = edit(md);
  if (next !== md) writeFileSafe(file, next);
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
  if (JSON.stringify(j.findings) !== before) writeFileSafe(file, JSON.stringify(j, null, 2) + "\n");
}

/** A copy of the judgments with the team's triage applied: severity a person set, and the priority (theirs alone). */
export function applyTriage(judgments, triage) {
  const view = structuredClone(judgments);
  (view.findings ?? []).forEach((f, i) => {
    const t = triage[i];
    if (!f || typeof f !== "object") return;
    for (const k of ["priority", "triageNote", "agentSeverity"]) delete f[k];
    if (!t) return;
    if (t.priority) f.priority = t.priority;
    if (t.triageNote) f.triageNote = t.triageNote;
    if (t.userSeverity && t.userSeverity !== f.severity) {
      f.agentSeverity = f.severity;
      f.severity = t.userSeverity;
    }
  });
  return view;
}

/** Every selected flow was skipped (the mode, switched off, not built, missing env): a green gate that proves nothing. Not when the app didn't start or `qagaze stop` kept them from running: the gate says that. */
export function nothingRan(results) {
  return results.flows.length > 0 && results.flows.every((f) => f.status === "skipped") && !results.gate?.appFailed && results.gate?.status !== "stopped";
}
export const NOTHING_RAN = "Nothing was tested: every flow was skipped";

/** "read-only: skipped create-project, signup" / "standard"; null for runs from before the modes. */
export function modeLine(run) {
  if (!MODES.includes(run?.mode)) return null;
  return `${run.mode}${run.skippedByMode?.length ? `: skipped ${run.skippedByMode.join(", ")}` : ""}`;
}

/** What a run says about an app it found running although qa.config.json can start one; null when that's not the case. */
export function reusedLine(run) {
  if (!run?.appReused) return null;
  const code = [run.branch, run.sha?.slice(0, 7)].filter(Boolean).join(" @ ") || "this folder";
  return `this run didn't start it, so it may not be the code of ${code} (an older build, or another checkout's app on that port)`;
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

/** "SWAG_USERNAME=problem_user": the --env values a run was given (never secrets), without the QA_REUSE_* build switches. */
export function envLine(run) {
  return Object.entries(run?.env ?? {}).filter(([k]) => !k.startsWith("QA_REUSE_")).map(([k, v]) => `${k}=${v}`).sort().join(" ");
}

/** "PASSED", "FAILED", "STOPPED" or "NOTHING TESTED" */
export const gateWord = (g) => String(g.status).replace("-", " ").toUpperCase();
/** The gate as the terminal shows it. */
export function gateTitle(g) {
  if (g.status === "nothing-tested") return c.yellow(gateWord(g));
  return g.status === "passed" ? c.green("GATE PASSED") : c.red(`GATE ${gateWord(g)}`);
}

/** "3 passed, 1 failed, 2 skipped (2 not built), 1 stopped" */
export function gateCounts(g) {
  return `${g.passed} passed, ${g.failed} failed, ${g.skipped} skipped${g.unbuilt ? ` (${g.unbuilt} not built${g.strict ? ", --strict: fails the gate" : ""})` : ""}${g.stopped ? `, ${g.stopped} stopped` : ""}${checkCounts(g)}`;
}

/** "7 accessibility rules broken, 20 across flows": a rule once for the run, then once per flow when that differs. */
export function a11yCount(x) {
  const rules = x.rules ?? x.count;
  return `${rules} accessibility rule${rules === 1 ? "" : "s"} broken${x.count > rules ? `, ${x.count} across flows` : ""}${x.unchecked ? `, ${x.unchecked} step${x.unchecked === 1 ? "" : "s"} not checked` : ""}`;
}

const CHECK_TEXT = { a11y: a11yCount, budgets: (x) => `${x.count} budget breach${x.count === 1 ? "" : "es"}` };
/** " · 2 accessibility rules broken (warn)" for each automatic check that ran; "" for old results. */
export function checkCounts(g) {
  return Object.entries(g.checks ?? {})
    .filter(([, x]) => x.mode !== "off")
    .map(([k, x]) => {
      // A check with per-item modes (budgets): only `failing` of them fail the gate.
      const how = x.failed ? (x.failing != null && x.failing < x.count ? `fail: ${x.failing} fail the gate` : "fail: fails the gate") : x.failing === 0 && x.count > 0 ? "warn" : x.mode;
      return ` · ${CHECK_TEXT[k](x)} (${how})`;
    })
    .join("");
}

/** "6 pages, 1 broken link, 1 external, 2 skipped" for a crawl run's results.crawl. */
export function crawlLine(cr) {
  const notFound = cr.pages.filter((p) => p.notFound).length;
  return `${plural(cr.pages.length, "page")}, ${plural(cr.brokenLinks.length, "broken link")}, ${notFound ? `${notFound} answering 200 with the app's "not found" page, ` : ""}${cr.external.length} external, ${cr.skipped.length} skipped${cr.partial ? " (partial: the crawl didn't finish)" : ""}`;
}

/** What went wrong on one crawled page, for the tables: "HTTP 404", "uncaught error", "2 console errors"… */
export function crawlProblems(p) {
  const out = [];
  if (p.status === 0) out.push(`didn't load${p.error ? `: ${p.error}` : ""}`);
  else if (p.status >= 400) out.push(`HTTP ${p.status}`);
  else if (p.error) out.push(p.error);
  if (p.notFound) out.push(`shows the app's "not found" page: probably a dead link`);
  if (p.pageErrors?.length) out.push(`uncaught error: ${p.pageErrors[0]}`);
  if (p.consoleErrors) out.push(`${p.consoleErrors} console error${p.consoleErrors > 1 ? "s" : ""}`);
  if (p.failedRequests) out.push(`${p.failedRequests} failed request${p.failedRequests > 1 ? "s" : ""}`);
  for (const b of p.budgets ?? []) out.push(budgetText(b));
  if (p.unsettled) out.push(`still unfinished when captured: ${p.unsettled}`);
  return out;
}

/** What a crawl's numbers don't say: where it really started, and which parts of the app it can't have seen. */
export function crawlNotes(cr) {
  const out = [];
  if (cr.origin) out.push(`the start page redirected to ${cr.origin}: the crawl went on there`);
  if (cr.pages.length) for (const s of cr.skipped.filter((s) => s.from === null)) out.push(`start page ${s.url} was not crawled: ${s.reason}`);
  const starts = cr.pages.filter((p) => p.from === null);
  for (const p of starts) {
    if (!p.redirectedTo && !p.signIn) continue;
    const what = p.redirectedTo ? `start page ${p.url} redirected to ${p.redirectedTo}` : `start page ${p.url} asks to sign in`;
    // The sign-in page itself as one of the starts hides nothing when another one is open.
    const hides = p.signIn && (p.redirectedTo || starts.every((x) => x.signIn));
    out.push(hides ? `${what}: pages behind the sign-in were not crawled` : what);
  }
  const n = cr.menus?.length ?? 0;
  if (n) out.push(`${n} collapsed menu${n === 1 ? " was" : "s were"} not opened (${cr.menus.slice(0, 8).join(", ")}${n > 8 ? ", …" : ""}): pages behind ${n === 1 ? "it" : "them"} may be missing, add them with --start`);
  return out;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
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

/** "3. Save the form" for step 3; "#4 3. Save the form" when the script step has another number than the spec's. */
export const stepLabel = (s, index = `#${s.index}`) => (String(s.name).startsWith(`${s.index}. `) ? s.name : `${index} ${s.name}`);

function html(r, j, { prevKeys, hasPrev, errors, ledger, decisions }) {
  const run = r.run;
  const allSteps = r.flows.flatMap((f) => f.steps.map((s) => ({ f, s })));
  const slowest = allSteps.reduce((a, b) => (!a || b.s.ms > a.s.ms ? b : a), null);
  const stepJ = new Map((j?.steps ?? []).map((s) => [`${s.flow}#${s.step}`, s]));
  const ledgerOf = new Map((j?.findings ?? []).map((f, i) => [f, ledger?.findings[i] ?? null]));
  const ruleOf = new Map((j?.findings ?? []).map((f, i) => [f, decisions.ruled[i] ?? null]));
  // A finding nobody prioritised ranks by its severity: a blocker with the P0s, a major with the P1s.
  const prio = (f) => (f.priority ? Number(f.priority.slice(1)) : SEVERITIES.indexOf(f.severity));
  const bySeverity = (a, b) => prio(a) - prio(b) || SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity);
  // Findings an active decision accepts leave the findings list and its tally; failed checks never do.
  const findings = (j?.findings ?? []).filter((f) => !ruleOf.get(f)?.suppressed).sort(bySeverity);
  const accepted = (j?.findings ?? []).filter((f) => ruleOf.get(f)?.suppressed).sort(bySeverity);
  const sevCount = (s) => findings.filter((f) => f.severity === s).length;
  const verdict = j?.verdict;
  const badge = verdict
    ? `<span class="pill big ${VERDICT_TONE[verdict]}">${VERDICT_LABEL[verdict]}</span>`
    : `<span class="pill big ${r.gate.status === "passed" ? "neutral" : r.gate.status === "nothing-tested" ? "warn" : "bad"}">${r.gate.status === "stopped" ? "Run stopped · not judged yet" : nothingRan(r) ? "Nothing was tested" : r.gate.status === "passed" ? "Checks passed · not judged yet" : "Checks failed · not judged yet"}</span>`;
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
  const failedSteps = allSteps.filter((x) => x.s.status === "failed").length;
  const metrics = [
    card("Flows passed", `${r.gate.passed} / ${r.gate.total}`, (nothingRan(r) ? `<span class="t-warn">nothing ran</span>` : r.gate.status === "passed" ? `<span class="t-ok">gate green</span>` : `<span class="t-bad">gate red${r.gate.appFailed ? " · app down" : r.gate.status === "stopped" ? " · stopped" : ""}${Object.entries(r.gate.checks ?? {}).filter(([, x]) => x.failed).map(([k]) => ` · ${k}`).join("")}</span>`) + (failedSteps ? ` · ${failedSteps} of ${allSteps.length} steps failed` : "")),
    j
      ? card("Findings", `${sevCount("blocker")} · ${sevCount("major")} · ${sevCount("minor")}`, `blocker · major · minor · ${sevCount("info") ? `${sevCount("info")} info · ` : ""}${accepted.length} accepted by decisions`)
      : card("Findings", "–", "waiting for the agent"),
    ledger
      ? card("Vs last run", `+${ledger.counts.new}`, `new · ${ledger.counts.recurring} recurring · ${ledger.counts.regressed ? `<span class="t-bad">${ledger.counts.regressed} regressed</span>` : "0 regressed"} · <span class="t-ok">${ledger.counts.fixed} fixed</span>`)
      : r.diff
      ? card("Vs last run", `+${r.diff.newFailures.length}`, `new failures · <span class="t-ok">${r.diff.fixed.length} fixed</span>`)
      : card("Vs last run", "–", "no earlier run to compare with"),
    slowest ? card("Slowest step", sec(slowest.s.ms), esc(`${slowest.f.id} › ${slowest.s.name}`)) : card("Slowest step", "–"),
  ].join("");

  const decisionNote = (d, shown) =>
    `<div class="small ${shown ? "t-warn" : "lbl"}">${shown ? "Decision (not applied: a failed scripted check is never suppressed, the gate is facts): " : "Decision: "}<b>${esc(d.meta.kind)}</b>${d.meta.expires ? ` until ${esc(d.meta.expires)}` : ""} · ${esc(d.meta.reason ?? "")} · <span class="mono">${esc(d.rel)}</span></div>`;
  const findingRow = (f) => {
    const imgs = (f.evidence ?? []).filter((e) => /\.(png|jpe?g|webp)$/i.test(e));
    const ev = imgs[0];
    const at = (flow, step) => `${flow} › ${stepLabel(r.flows.find((x) => x.id === flow)?.steps.find((s) => s.index === step) ?? { index: step, name: "" })}`;
    const where = [f.flow && (f.step != null ? at(f.flow, f.step) : f.flow), f.alsoAt?.length && `also at ${f.alsoAt.map((x) => at(x.flow, x.step)).join(", ")}`, f.category, SOURCE_LABEL[f.source]].filter(Boolean).join(" · ");
    const rule = ruleOf.get(f);
    return `<div class="row finding"><span class="pill ${rule?.suppressed ? "neutral" : SEV_TONE[f.severity]}">${esc(cap(f.severity))}</span>
<div class="grow"><div>${f.priority ? `<span class="pill ${f.priority === "p0" || f.priority === "p1" ? "bad" : "neutral"}" title="${esc(PRIORITY_TEXT[f.priority] ?? "")}">${esc(f.priority.toUpperCase())}</span> ` : ""}${f.id != null ? `<span class="lbl small">${esc(f.id)}</span> ` : ""}${esc(f.title)}${f.agentSeverity ? ` <span class="lbl small" title="${esc(f.triageNote ?? "")}">severity set by the team (agent said ${esc(f.agentSeverity)})</span>` : ""}${f.confidence === "low" ? ` <span class="pill warn" title="The agent isn't sure: check it">Needs a look</span>` : ""}</div><div class="lbl small">${esc(where)}</div>${f.impact ? `<div class="small"><b>Impact:</b> ${esc(f.impact)}</div>` : ""}${rule ? decisionNote(rule.decision, !rule.suppressed) : ""}${analysis(f, imgs, rule)}</div>
${ledgerPill(ledgerOf.get(f)) ?? (isNew(f) ? `<span class="pill accent">New</span>` : "")}${ev ? `<img class="thumb" src="${esc(ev)}" alt="evidence" loading="lazy">` : ""}</div>`;
  };
  // The in-depth part of a finding, folded: repro, expected vs actual, likely cause, fix, every
  // screenshot, and how to mark it a false positive so it doesn't come back.
  const analysis = (f, imgs, rule) => {
    const parts = [];
    if (f.repro?.length) parts.push(`<div><b>Steps to reproduce</b><ol>${f.repro.map((x) => `<li>${esc(x)}</li>`).join("")}</ol></div>`);
    if (f.expected || f.actual) parts.push(`<div class="kv">${f.expected ? `<div><b>Expected</b> ${esc(f.expected)}</div>` : ""}${f.actual ? `<div><b>Actual</b> ${esc(f.actual)}</div>` : ""}</div>`);
    if (f.cause) parts.push(`<div><b>Likely cause</b> ${esc(f.cause)}</div>`);
    if (f.fix) parts.push(`<div><b>Suggested fix</b> ${esc(f.fix)}</div>`);
    if (f.detail) parts.push(`<div class="pre">${esc(f.detail)}</div>`);
    if (imgs.length > 1) parts.push(`<div class="evrow">${imgs.map((e) => `<img class="thumb" src="${esc(e)}" alt="evidence" loading="lazy">`).join("")}</div>`);
    if (j && f.id && !rule?.suppressed && f.source !== "check")
      parts.push(`<div class="lbl">Not a bug? Tell the agent "${esc(f.id)} is a false positive" (or intended), or run <code class="cmd">qagaze decide ${esc(run.id)}:${esc(f.id)} --kind false-positive --reason "…"</code>: it stops coming back.</div>`);
    if (!parts.length) return "";
    const open = f.severity === "blocker" ? " open" : "";
    return `<details${open}><summary class="lbl small">analysis${f.confidence ? ` · confidence ${esc(f.confidence)}` : ""}</summary><div class="small depth">${parts.join("")}</div></details>`;
  };
  // The team's priority decides which group a finding is in; without one, its severity does. A blocker always leads.
  const isUrgent = (f) => f.severity === "blocker" || (f.priority ? f.priority === "p0" || f.priority === "p1" : f.severity === "major");
  // Neither to fix nor to polish: the team said the app is right, so the flow is wrong.
  const contradicted = findings.filter((f) => contradicts(ruleOf.get(f)));
  const rest = findings.filter((f) => !contradicts(ruleOf.get(f)));
  const urgent = rest.filter(isUrgent);
  const polish = rest.filter((f) => !isUrgent(f));
  const group = (label, sub, list) => (list.length ? `<div class="group"><div class="ghead"><b>${label} (${list.length})</b> <span class="lbl small">${sub}</span></div>${list.map(findingRow).join("")}</div>` : "");
  const prioritised = findings.some((f) => f.priority);
  const findingRows = findings.length
    ? group("Fix before release", `blockers, major issues${prioritised ? " and what the team marked P0 or P1" : ""}`, urgent) + group("Polish and questions", `minor issues, copy, suggestions${prioritised ? " and what the team put off (P2, P3)" : ""}; fine to ship with`, polish) + group("The flow contradicts a decision", "a check asks for what the team ruled out, and fails every run until the flow's spec changes and its script is built again", contradicted)
    : `<div class="lbl small">${j ? (accepted.length ? "No findings outside the ones accepted by decisions." : "No findings.") : "The agent hasn't judged this run yet. Scripted results are below."}</div>`;
  const acceptedBox = accepted.length
    ? `<div class="card" id="accepted"><div class="head"><b>Accepted by decisions (${accepted.length})</b><span class="lbl small">not counted in the findings or the verdict · knowledge/decisions</span></div>${accepted.map(findingRow).join("")}</div>`
    : "";
  const checklist = Array.isArray(j?.checklist) ? j.checklist : [];
  const CHECK_ICON = { pass: `<span class="t-ok">✓</span>`, issue: `<span class="t-warn">!</span>`, fail: `<span class="t-bad">✕</span>`, "not-tested": `<span class="lbl">–</span>` };
  const checkCount = (x) => checklist.filter((c) => c.result === x).length;
  const areas = [...new Set(checklist.map((c) => c.area))];
  const checklistBox = checklist.length
    ? `<div class="card" id="checklist"><div class="head"><b>What was checked</b><span class="lbl small">${checkCount("pass")} passed · ${checkCount("issue")} with issues · ${checkCount("fail")} failed · ${checkCount("not-tested")} not tested</span></div>${areas
        .map((a) => `<div class="checks"><div class="lbl small">${esc(a)}</div>${checklist
          .filter((c) => c.area === a)
          .map((c) => `<div class="row small">${CHECK_ICON[c.result] ?? "?"}<div class="grow">${esc(c.check)}${c.note ? ` <span class="lbl">· ${esc(c.note)}</span>` : ""}</div>${c.finding ? `<span class="pill neutral">${esc(c.finding)}</span>` : ""}</div>`)
          .join("")}</div>`)
        .join("")}</div>`
    : "";
  const review = decisions.all.filter((d) => d.expired || d.error);
  const reviewBox = review.length
    ? `<div class="card warnbox" id="decisions-review"><div class="head"><b>Decisions to review (${review.length})</b><span class="lbl small">no longer applied: renew, change or delete them (qagaze decisions)</span></div>${review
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
          const note = sj?.note ?? (s.status === "failed" ? "Check failed" : s.status === "skipped" ? `skipped: ${s.error ?? ""}` : sj ? "" : "not judged");
          const sp = typeof s.specStep === "number" ? (f.trace ?? []).find((t) => t.spec === s.specStep) : null;
          const specLine = sp ? `<div class="lbl small">spec ${sp.spec}: ${esc(sp.text)}</div>` : s.specStep === "setup" ? `<div class="lbl small">setup (not a spec step)</div>` : "";
          const match = sj?.matches_spec === "no" ? `<div class="small t-bad">✕ not what the spec says: ${esc(sj.spec_reason)}</div>` : sj?.matches_spec === "yes" ? `<div class="small t-ok" title="${esc(sj.spec_reason)}">matches spec</div>` : "";
          const shots = [s.screenshot, ...s.snaps.map((x) => x.screenshot)].filter(Boolean);
          return `<div class="step"><div class="shotwrap">${shots[0] ? `<img class="shot${s.status === "failed" ? " failed" : ""}" src="${esc(shots[0])}" alt="${esc(s.name)}" loading="lazy">` : `<div class="shot empty">no screenshot</div>`}${shots.length > 1 ? `<span class="more">+${shots.length - 1}</span>` : ""}</div>
<div class="small">${ic} ${esc(stepLabel(s))} <span class="lbl">${sec(s.ms)}</span></div>${specLine}<div class="lbl small">${esc(note)}</div>${match}${shots
            .slice(1)
            .map((x) => `<img class="hidden-shot" src="${esc(x)}" alt="extra" loading="lazy">`)
            .join("")}</div>`;
        })
        .join("");
      const detail = f.steps
        .filter((s) => s.status === "failed" || s.console.some((m) => m.type === "error") || s.failedRequests.length || s.dialogs?.length)
        .map((s) => {
          const lines = [stepLabel(s)];
          if (s.expect) lines.push(`expect: ${s.expect}`);
          if (s.error) lines.push(`error: ${s.error}`);
          for (const d of s.dialogs ?? []) lines.push(`dialog: ${d.type} (${d.action}): ${d.message}`);
          for (const m of s.console.filter((m) => m.type === "error").slice(0, 5)) lines.push(`console: ${consoleText(m)}`);
          for (const q of s.failedRequests.slice(0, 5)) lines.push(`network: ${q.method ?? ""} ${String(q.url).replace(/\?.*$/, "")} → ${q.status || q.error || "failed"}`);
          return esc(lines.join("\n"));
        })
        .join("\n\n");
      const flowErr = !failedAt && f.error ? esc(f.status === "skipped" ? f.error : `error: ${f.error}`) : "";
      const arts = (f.artifacts ?? []).map((a) => (a.path ? `<a href="${esc(a.path)}">${esc(a.name)}</a>` : `<span class="t-bad">${esc(a.name)}: ${esc(a.error)}</span>`)).join(" · ");
      const a11y = a11yTable(f, r) + budgetTable(f, r);
      const trace = f.traceZip ? `<div class="lbl small">Playwright trace: <a href="${esc(f.traceZip)}">${esc(f.traceZip)}</a> <span class="mono">npx playwright show-trace ${esc(f.traceZip)}</span></div>` : "";
      return `<div class="card" id="flow-${esc(f.id)}"><div class="head"><div><b>${esc(f.id)}</b> <span class="lbl">· ${esc(f.title)}${f.steps.length ? ` · ${plural(f.steps.length, "step")} · ${sec(f.ms)}` : ""}${f.scriptState && f.scriptState !== "ok" ? ` · script ${esc(f.scriptState)}` : ""}</span></div>${status}</div>
${f.steps.length ? `<div class="steps">${steps}</div>` : ""}${detail || flowErr ? `<pre class="mono">${[detail, flowErr].filter(Boolean).join("\n\n")}</pre>` : ""}${f.errorScreenshot ? `<img class="thumb" src="${esc(f.errorScreenshot)}" alt="flow error">` : ""}${arts ? `<div class="lbl small">Artifacts: ${arts}</div>` : ""}${a11y}${trace}</div>`;
    })
    .join("");

  const net = r.network.length
    ? `<div class="card"><b>Failed requests</b>${r.network
        .slice(0, 15)
        .map((n) => `<div class="row small"><span class="mono">${esc(n.method)} ${esc(n.url)}</span><span class="grow"></span><span class="pill bad">${esc(n.status || n.error || "failed")}</span><span class="lbl">×${n.count}</span></div>`)
        .join("")}</div>`
    : "";
  const notRun = r.notRun?.length ? `<div class="card"><b>Not run</b>${r.notRun.map((n) => `<div class="row small">${esc(n.id)} <span class="lbl">${esc(n.reason)}</span></div>`).join("")}</div>` : "";
  const crawlCard = r.crawl ? crawlHtml(r.crawl) : "";
  const frozenBox = frozenWarnings(run).map((w) => `<div class="card warnbox"><b>${esc(cap(w.split(":")[0]))}</b><div class="small">${esc(w.slice(w.indexOf(":") + 1).trim())}</div></div>`).join("");
  const t = run.timing;
  const ranMode = modeLine(run);
  const modeRow = ranMode ? `<div class="lbl small">Mode: ${esc(ranMode)} · ${esc(run.baseUrl ?? "")}${envLine(run) ? ` · ${esc(envLine(run))}` : ""}</div>` : "";
  const reused = reusedLine(run);
  const appRow = reused ? `<div class="lbl small">App: already up when the run began; ${esc(reused)}</div>` : "";
  const nothingBox = nothingRan(r) ? `<div class="card warnbox"><b>${NOTHING_RAN}</b><div class="small">No check ran, so this run says nothing about the app. See why under each flow below.</div></div>` : "";
  const timeRow = t ? `<div class="lbl small">Time (wall clock): ${esc(timingLine(t))}${run.frozen && r.flows.some((f) => f.status !== "skipped") ? ` · <span class="t-ok">frozen scripts</span>` : ""}</div>` : "";
  const errBox = errors.length ? `<div class="card warnbox"><b>judgments.json has problems, so it's not shown</b><pre class="mono">${esc(errors.join("\n"))}</pre></div>` : "";
  const nb = notBuiltLine(run);
  const notBuilt = nb ? `<div class="card notbuilt"><b>${esc(nb)}</b></div>` : "";

  const title = `${PRODUCT} ${run.reuse ? "build run (reused state)" : r.crawl ? "crawl report" : "report"}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}: ${esc(run.repo)} ${esc(run.id)}</title><link rel="icon" type="image/svg+xml" href="${FAVICON}"><style>${CSS}</style></head><body><main>
<div class="card"><div class="head"><div><h1><span class="mark">${MARK_SVG}</span>${title}: ${esc(run.repo)}</h1>
<div class="lbl">${esc(run.branch ?? "")}${run.sha ? ` @ ${esc(run.sha.slice(0, 7))}` : ""}${run.dirty ? " (uncommitted changes)" : ""} · ${esc(new Date(run.startedAt).toLocaleString())} · ${sec(run.durationMs)}${j?.judgedBy ? ` · judged by ${esc(j.judgedBy)}` : ""}</div></div>${badge}</div>
<div class="metrics">${metrics}</div>${modeRow}${appRow}${timeRow}</div>
${nothingBox}${frozenBox}${errBox}${j?.summary ? `<div class="card"><div class="lbl">Agent summary</div><div class="voice">${esc(j.summary)}</div></div>` : ""}
<div class="card"><div class="head"><b>Findings</b><span class="lbl small">${[findings.length > 1 && `sorted by ${prioritised ? "priority; without one, by severity" : "severity"}`, accepted.length && `${accepted.length} accepted by decisions (<a href="#accepted">below</a>)`].filter(Boolean).join(" · ")}</span></div>${findingRows}</div>
${checklistBox}${acceptedBox}${reviewBox}${fixedBox}${crawlCard}${flowCards}${net}${notRun}${notBuilt}
<div class="lbl small foot">${esc(run.id)} · results.json · judgments.json · review.md · summary.md · qagaze ${esc(run.tool)} · ${esc(run.engine ?? "")}<br>${esc(TAGLINE)}</div>
</main><dialog id="lb"><div id="lbimgs"></div><div id="lbcap" class="lbl small"></div></dialog>
<script>${REPORT_SCRIPT}</script></body></html>`;
}

/** The report's only script (click a screenshot to enlarge it). The dashboard's CSP allows it by its hash, and nothing else. */
export const REPORT_SCRIPT = `const d=document.getElementById("lb"),b=document.getElementById("lbimgs"),c=document.getElementById("lbcap");
const show=els=>{b.replaceChildren(...els.map(el=>Object.assign(new Image(),{src:el.src})));c.textContent=els.map(el=>el.getAttribute("src")).join(" · ");d.showModal();d.scrollTop=0};
document.querySelectorAll("img.shot,img.thumb").forEach(el=>el.addEventListener("click",()=>show([el])));
document.querySelectorAll(".more").forEach(el=>el.addEventListener("click",()=>show([...el.closest(".step").querySelectorAll("img")])));
d.addEventListener("click",()=>d.close());`;

/** axe runs inside the tested page, which can fake its results: only a web address becomes a link. */
const ruleLink = (v) => (/^https?:\/\//i.test(v.helpUrl ?? "") ? `<a href="${esc(v.helpUrl)}" rel="noopener noreferrer">${esc(v.id)}</a>` : esc(v.id));
/** The first element a rule is broken on; the others (selectors can be long, and are often alike) folded. */
function elements({ targets: [first, ...rest], nodes }) {
  if (nodes < 2) return esc(first);
  const unlisted = nodes - 1 - rest.length;
  return `${esc(first)}<details><summary class="lbl">+${nodes - 1} more</summary>${[...rest.map(esc), unlisted > 0 && `and ${unlisted} not listed`].filter(Boolean).join("<br>")}</details>`;
}
const IMPACT_TONE = { critical: "bad", serious: "bad", moderate: "warn", minor: "neutral" };
/** A flow's accessibility violations as a table (each rule once, with the step it first showed in). */
function a11yTable(f, r) {
  const ch = r.gate.checks?.a11y;
  if (!ch || ch.mode === "off" || !f.steps.length) return "";
  const missed = f.steps.filter((s) => s.a11yError).length;
  const unchecked = missed ? ` · <span class="t-warn">${missed} of ${f.steps.length} steps not checked</span>` : "";
  if (!f.a11y?.length) return `<div class="a11y lbl small">Accessibility: no violations at impact ${esc(r.run.checks?.a11yImpact ?? "serious")} and up${unchecked}</div>`;
  const rows = f.a11y
    .map(
      (v) =>
        `<tr><td><span class="pill ${IMPACT_TONE[v.impact] ?? "neutral"}">${esc(v.impact)}</span></td><td>${ruleLink(v)}</td><td>${esc(v.help)}</td><td data-l="step">#${v.step}${v.steps.length > 1 ? ` (+${v.steps.length - 1})` : ""}</td><td class="mono">${elements(v)}</td></tr>`,
    )
    .join("");
  return `<div class="a11y"><div class="lbl small">Accessibility (${esc(ch.mode)}${ch.mode === "fail" ? ": fails the gate" : ""}): ${f.a11y.length} rule${f.a11y.length === 1 ? "" : "s"} broken${unchecked}</div>
<table><thead><tr><th>Impact</th><th>Rule</th><th>What's wrong</th><th>Step</th><th>Elements</th></tr></thead>${rows}</table></div>`;
}

const BUDGET_UNIT = { lcpMs: " ms" };
const BUDGET_NAME = { consoleErrors: "Console errors", failedRequests: "Failed requests", lcpMs: "LCP", cls: "CLS" };
/** A flow's budgets: each one checked, its actual value, its limit and the step where the worst value happened. */
function budgetTable(f, r) {
  const ch = r.gate.checks?.budgets;
  if (!ch || ch.mode === "off" || !f.budgets?.length) return "";
  const n = f.budgets.filter((b) => b.breached).length;
  const rows = f.budgets
    .map((b) => {
      const s = b.step != null ? f.steps.find((x) => x.index === b.step) : null;
      const u = BUDGET_UNIT[b.name] ?? "";
      const pill = b.breached ? `<span class="pill ${b.mode === "fail" ? "bad" : "warn"}">over (${esc(b.mode)})</span>` : `<span class="pill ok">ok</span>`;
      return `<tr><td>${pill}</td><td>${esc(BUDGET_NAME[b.name] ?? b.name)}</td><td>${b.actual ?? "–"}${b.actual != null ? u : ""}</td><td data-l="max">${b.max}${u}</td><td>${s ? esc(stepLabel(s)) : ""}</td></tr>`;
    })
    .join("");
  return `<div class="a11y"><div class="lbl small">Budgets: ${n ? `${n} breached${f.budgets.some((b) => b.breached && b.mode === "fail") ? " · fails the gate" : ""}` : "all within limits"}</div>
<table><thead><tr><th>Result</th><th>Budget</th><th>Actual</th><th>Max</th><th>Worst at step</th></tr></thead>${rows}</table></div>`;
}

const cap = (s) => String(s ?? "").charAt(0).toUpperCase() + String(s ?? "").slice(1);

function crawlHtml(cr) {
  const pageRows = cr.pages
    .map((p, i) => {
      const probs = crawlProblems(p);
      const bad = p.status === 0 || p.status >= 400 || p.error || p.pageErrors?.length;
      return `<tr><td>${esc(p.step ?? i + 1)}</td><td class="mono">${esc(p.url)}${p.redirectedTo ? ` <span class="lbl">→ ${esc(p.redirectedTo)}</span>` : ""}</td><td><span class="pill ${bad ? "bad" : p.status ? "ok" : "neutral"}">${esc(p.status ?? "–")}</span></td><td class="mono" data-l="from">${esc(p.from ?? "start")}</td><td data-l="depth">${esc(p.depth)}</td><td class="${bad ? "t-bad" : probs.length ? "t-warn" : ""}">${esc(probs.join("; "))}</td></tr>`;
    })
    .join("");
  const list = (title, rows, fmt) => (rows.length ? `<div class="lbl small" style="margin-top:10px"><b>${title}</b></div>${rows.map((x) => `<div class="row small">${fmt(x)}</div>`).join("")}` : "");
  return `<div class="card" id="crawl"><div class="head"><b>Crawl</b><span class="lbl small">${esc(crawlLine(cr))} · start ${esc([cr.settings?.start ?? "/"].flat().join(", "))} · depth ${esc(cr.settings?.depth ?? "")} · max ${esc(cr.settings?.maxPages ?? "")}</span></div>
${crawlNotes(cr).map((x) => `<div class="small t-warn">${esc(x)}</div>`).join("")}
<table><thead><tr><th>#</th><th>Page</th><th>Status</th><th>From</th><th>Depth</th><th>Problems</th></tr></thead>${pageRows}</table>
${list("Broken links", cr.brokenLinks, (b) => `<span class="pill bad">${esc(b.status || "failed")}</span><span class="mono">${esc(b.url)}</span><span class="lbl">linked from ${esc(b.from)}</span>`)}
${list("External links (not visited)", cr.external, (x) => `<span class="mono">${esc(x.url)}</span><span class="lbl">from ${esc(x.from ?? "")}</span>`)}
${list("Skipped", cr.skipped, (x) => `<span class="mono">${esc(x.url)}</span><span class="lbl">${esc(x.reason)}${x.from ? ` · from ${esc(x.from)}` : ""}</span>`)}</div>`;
}

const CSS = `
:root{color-scheme:light dark;--bg:#f7f7f5;--card:#fff;--text:#1f1f1d;--muted:#6b6a66;--border:rgba(0,0,0,.09);--neutral:#efeee9;
--ok-bg:#eaf3de;--ok:#3b6d11;--bad-bg:#fcebeb;--bad:#a32d2d;--warn-bg:#faeeda;--warn:#854f0b;--acc-bg:#e6f1fb;--acc:#185fa5;--radius:8px}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1f1f1e;--text:#ecebe6;--muted:#9c9a93;--border:rgba(255,255,255,.08);--neutral:#2a2a28;
--ok-bg:#27500a;--ok:#c0dd97;--bad-bg:#501313;--bad:#f7c1c1;--warn-bg:#412402;--warn:#fac775;--acc-bg:#0c447c;--acc:#b5d4f4}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-wrap:anywhere}
main{max-width:1100px;margin:0 auto;padding:24px 16px}.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px 20px;margin-bottom:12px}
.head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:4px 12px;margin-bottom:8px}.head>div{flex:1 1 190px;min-width:0}h1{font-size:20px;font-weight:500;margin:0}.mark{color:var(--acc);display:inline-flex;vertical-align:-3px;margin-right:8px}
.lbl{color:var(--muted);font-size:13px}.small{font-size:12px}.card>.small:not(.row){margin-top:6px}.grow{flex:1;min-width:0}.mono,pre{font-family:ui-monospace,Menlo,monospace;font-size:12px}
pre.mono{background:var(--neutral);border-radius:var(--radius);padding:10px 12px;white-space:pre-wrap;color:var(--muted);margin:12px 0 0}
.pre{white-space:pre-wrap}.group+.group{margin-top:14px}.ghead{margin:4px 0 2px}.depth{display:grid;gap:6px;padding:6px 0}.depth ol{margin:2px 0 0 18px;padding:0}.kv{display:grid;gap:2px}.evrow{display:flex;gap:6px;flex-wrap:wrap}.cmd{user-select:all;font-family:ui-monospace,Menlo,monospace;font-size:12px}.checks{margin-top:8px}.checks .row>:first-child{width:14px;text-align:center}.pill{font-size:12px;padding:2px 8px;border-radius:var(--radius);white-space:nowrap}.pill.big{font-size:14px;padding:4px 12px}
.ok{background:var(--ok-bg);color:var(--ok)}.bad{background:var(--bad-bg);color:var(--bad)}.warn{background:var(--warn-bg);color:var(--warn)}
.neutral{background:var(--neutral);color:var(--muted)}.accent{background:var(--acc-bg);color:var(--acc)}.t-ok{color:var(--ok)}.t-bad{color:var(--bad)}.t-warn{color:var(--warn)}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-top:8px}.metric{background:var(--neutral);border-radius:var(--radius);padding:10px 12px}
.metric .val{font-size:20px;font-weight:500}.metric .sub{font-size:12px;color:var(--muted)}
.voice{font-family:Georgia,"Times New Roman",serif;font-size:16px;line-height:1.6;margin-top:4px}
.row{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;padding:10px 0;border-top:1px solid var(--border)}.row.small{padding:6px 0}.finding{align-items:flex-start}.finding>.pill:first-child{min-width:60px;text-align:center}
.thumb{width:96px;aspect-ratio:16/10;object-fit:cover;object-position:top;border-radius:6px;border:1px solid var(--border);cursor:zoom-in}
.steps{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}
.shotwrap{position:relative}.shot{width:100%;aspect-ratio:16/10;object-fit:cover;object-position:top;border-radius:6px;border:1px solid var(--border);cursor:zoom-in;display:block;background:var(--neutral)}
.shot.failed{outline:2px solid var(--bad)}.shot.empty{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:12px;cursor:default}
.more{position:absolute;right:6px;bottom:6px;background:var(--card);border-radius:6px;font-size:11px;padding:1px 6px;cursor:pointer}.hidden-shot{display:none}
.step .small{margin-top:4px}details summary{cursor:pointer}.warnbox{border-color:var(--warn)}
.foot{padding:4px}a{color:var(--acc)}
.a11y{margin-top:12px}table{width:100%;border-collapse:collapse;margin-top:4px;font-size:12px;overflow-wrap:normal}th,td{text-align:left;vertical-align:top;padding:4px 8px;border-top:1px solid var(--border)}td.mono,td:last-child{overflow-wrap:anywhere;min-width:6em}
dialog{border:none;border-radius:12px;padding:8px;max-width:95vw;max-height:95vh;background:var(--card)}dialog::backdrop{background:rgba(0,0,0,.6)}
dialog img{max-width:92vw;display:block;margin-bottom:8px}
@media (max-width:700px){main{padding:12px}.card{padding:14px}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.steps{grid-template-columns:repeat(auto-fill,minmax(140px,1fr))}
/* The text of a finding and the last cell of a table row (what is wrong there) get the whole width. */
.finding>.grow{order:1;flex-basis:100%}.finding>.thumb{order:2;width:160px}
thead,td:empty{display:none}tr{display:flex;flex-wrap:wrap;gap:2px 10px;padding:6px 0;border-top:1px solid var(--border)}td{padding:0;border:0}td:last-child{flex-basis:100%}td[data-l]::before{content:attr(data-l) " ";font-family:system-ui,sans-serif;color:var(--muted)}}`;
