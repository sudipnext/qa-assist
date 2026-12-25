// Decisions: the user's rulings on findings, committed at qagaze/knowledge/decisions/<slug>.md.
//   front matter  id, kind (intended | ignore | false-positive | accept-until), match, reason, by, date, expires
//   match         { fingerprint } | { category?, title: <regex> } | { url: <regex> }, each with optional flows: [ids]
//   body          free text
// `qagaze decide` writes one; `qagaze decisions` lists them. `qagaze report` suppresses the findings an
// active decision matches (never a failed scripted check: the gate is facts) and lists expired ones to review.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { listFlows } from "./flows.mjs";
import { applyDecision, CATEGORIES, cleaner, findBug, fingerprint, formatBug, ledgerId, loadBugs, normalizeText, olderFingerprints, parseBug, withLedger, yamlScalar } from "./knowledge.mjs";
import { c, findQaDir, git, parseArgs, readJson, resolveRunDir, shq, UsageError, writeFileSafe } from "./util.mjs";

export const DECISION_KINDS = ["intended", "ignore", "false-positive", "accept-until"];
/** Kinds that close the bug for good: its ledger status becomes wontfix. accept-until is temporary. */
export const WONTFIX_KINDS = new Set(["intended", "ignore", "false-positive"]);
const FIELDS = ["id", "kind", "title", "match", "reason", "by", "date", "expires"];
const MATCH_KEYS = ["fingerprint", "category", "title", "url", "flows"];
/** Findings a `url` match applies to: the ones about requests and console errors. */
const URL_FINDINGS = new Set(["network", "console"]);
/** A day that exists, as YYYY-MM-DD (2026-13-45 has the form, but compares as active until the year ends). */
function isDate(s) {
  const d = new Date(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(+d) && d.toISOString().startsWith(s);
}

export function decisionsDir(qaDir) {
  return path.join(qaDir, "knowledge", "decisions");
}

/** Local date as YYYY-MM-DD. */
export function today(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Check a decision's front matter. Returns { error, re } (re: compiled title/url regexes, case-insensitive).
 * A decision with an error never matches anything; `decisions` and `report` list it.
 */
export function checkDecision(meta) {
  const m = meta.match;
  const re = {};
  if (!DECISION_KINDS.includes(meta.kind)) return { error: `kind must be one of ${DECISION_KINDS.join(", ")}` };
  if (!m || typeof m !== "object" || Array.isArray(m)) return { error: "match is missing (fingerprint, category + title, or url)" };
  const unknown = Object.keys(m).filter((k) => !MATCH_KEYS.includes(k));
  if (unknown.length) return { error: `match: unknown key ${unknown.join(", ")} (use ${MATCH_KEYS.join(", ")})` };
  if (!m.fingerprint && !m.title && !m.url) return { error: "match needs fingerprint, title (regex, with an optional category) or url (regex)" };
  if (m.category != null && !CATEGORIES.includes(m.category)) return { error: `match.category must be one of ${CATEGORIES.join(", ")}` };
  if (m.flows != null && !(Array.isArray(m.flows) && m.flows.every((x) => typeof x === "string"))) return { error: "match.flows must be a list of flow ids" };
  for (const k of ["title", "url"]) {
    if (m[k] == null) continue;
    try {
      re[k] = new RegExp(String(m[k]), "i");
    } catch (e) {
      return { error: `match.${k} is not a valid regex: ${e.message}` };
    }
  }
  if (meta.expires != null && !isDate(String(meta.expires))) return { error: "expires must be a date, YYYY-MM-DD" };
  if (meta.kind === "accept-until" && meta.expires == null) return { error: "accept-until needs expires (YYYY-MM-DD)" };
  return { error: null, re };
}

/** Every decision, sorted by id: { id, file, meta, body, error, expired, active, re }. */
export function loadDecisions(qaDir, { now = today() } = {}) {
  const dir = decisionsDir(qaDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".md"))
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      const { meta, body } = parseBug(readFileSync(file, "utf8"));
      const id = String(meta.id ?? name.slice(0, -3));
      const { error, re } = checkDecision(meta);
      const expired = !error && meta.expires != null && String(meta.expires) < now; // active through the expiry day
      return { id, file, rel: `knowledge/decisions/${name}`, meta: { ...meta, id }, body, error, expired, active: !error && !expired, re };
    });
}

/** What a decision matches, in words: "title /^Button/ · flows login". */
export function describeMatch(m) {
  return [m?.fingerprint && `fingerprint ${m.fingerprint}`, m?.category && `category ${m.category}`, m?.title && `title /${m.title}/`, m?.url && `url /${m.url}/`, m?.flows?.length && `flows ${m.flows.join(",")}`].filter(Boolean).join(" · ");
}

/** Does an active decision cover this finding (fp: its fingerprint)? Every key in `match` must agree. */
export function matchDecision(d, finding, fp) {
  if (!d.active || !finding || typeof finding !== "object") return false;
  const m = d.meta.match;
  if (m.flows?.length && !m.flows.includes(finding.flow)) return false;
  if (m.fingerprint && String(m.fingerprint) !== fp) return false;
  if (m.category && m.category !== finding.category) return false;
  if (d.re.title && !d.re.title.test(String(finding.title ?? ""))) return false;
  if (d.re.url) {
    if (!URL_FINDINGS.has(finding.source) && !URL_FINDINGS.has(finding.category)) return false;
    if (![finding.url, finding.title, finding.detail].some((s) => s != null && d.re.url.test(String(s)))) return false;
  }
  return true;
}

/**
 * Apply decisions to a run's findings. One entry per finding: { fingerprint, decision, suppressed } or null
 * when no active decision matches. A failed scripted check (`source: check`) is never suppressed: the
 * decision is only shown next to it. Fingerprint matches win over regex matches. `bugs`: the ledger
 * (loadBugs), so a decision on a bug holds for every fingerprint that bug has or had.
 */
export function ruleFindings(decisions, findings, results, bugs = new Map()) {
  const active = decisions.filter((d) => d.active);
  const ordered = [...active.filter((d) => d.meta.match.fingerprint), ...active.filter((d) => !d.meta.match.fingerprint)];
  return (Array.isArray(findings) ? findings : []).map((f) => {
    if (!f || typeof f !== "object") return null;
    const id = ledgerId(f, results, bugs);
    const bug = bugs.get(id)?.meta;
    const fps = new Set([id, fingerprint(f, results), ...(bug?.aliases ?? [])]);
    const sameTitle = (d) => normalizeText(d.meta.title) === normalizeText(bug?.title ?? f.title); // the bug's: a finding of it may be worded differently
    const d = ordered.find((x) => [...fps, ...(sameTitle(x) ? olderFingerprints(f, results) : [])].some((fp) => matchDecision(x, f, fp)));
    return d ? { fingerprint: id, decision: d, suppressed: f.source !== "check" } : null;
  });
}

/** Does the ruling say that a failed check asks for the wrong thing? Then only a change to the flow settles it. */
export const contradicts = (r) => !!r && !r.suppressed && WONTFIX_KINDS.has(r.decision.meta.kind);
const wayOut = (flow) => (!flow || flow === "crawl" ? "leave the page out of the crawl (`crawl.exclude` in qa.config.json)" : `change the step or "What good looks like" in qagaze/flows/${flow}.md and build its script again`);

/** "2 findings accepted by decisions · 1 decision to review" */
export function decisionsLine(ruled, decisions) {
  const n = ruled.filter((r) => r?.suppressed).length;
  const shown = ruled.filter((r) => r && !r.suppressed).length;
  const review = decisions.filter((d) => d.expired || d.error).length;
  return [
    `${n} finding${n === 1 ? "" : "s"} accepted by decisions (not counted)`,
    shown && `${shown} failed check${shown === 1 ? "" : "s"} with a decision (still counted: the gate is facts)`,
    `${review} decision${review === 1 ? "" : "s"} to review`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const cap = (s) => String(s ?? "").charAt(0).toUpperCase() + String(s ?? "").slice(1);
const decisionRef = (d) => `${d.meta.kind === "accept-until" ? "accepted" : d.meta.kind}${d.meta.expires ? ` until ${d.meta.expires}` : ""}: ${d.meta.reason ?? ""} \`${d.rel}\``;

/** "Decisions to review" lines: expired decisions and ones QAGaze can't read. */
export function reviewLines(decisions) {
  return decisions
    .filter((d) => d.expired || d.error)
    .map((d) => (d.error ? `\`${d.id}\`: can't be used: ${d.error} \`${d.rel}\`` : `\`${d.id}\` (${d.meta.kind}) expired ${d.meta.expires}: ${d.meta.reason ?? ""} \`${d.rel}\``));
}

/** The decisions block of report.md and summary.md (between markers, refreshed by `qagaze report`). */
export function decisionsMarkdown(ruled, findings, decisions) {
  const L = ["<!-- qagaze:decisions (refreshed by `qagaze report`; edit outside these markers) -->", `**Decisions:** ${decisionsLine(ruled, decisions)}`];
  const rows = (pick) => ruled.map((r, i) => r && pick(r) && { r, f: findings[i] }).filter(Boolean);
  const line = ({ r, f }) => `- [${cap(f.severity)}] ${f.title}${f.flow ? ` (${f.flow})` : ""}: ${decisionRef(r.decision)}`;
  const accepted = rows((r) => r.suppressed);
  const shown = rows((r) => !r.suppressed);
  if (accepted.length) L.push("", "**Accepted by decisions:**", ...accepted.map(line));
  if (shown.length) L.push("", "**Failed checks with a decision (not suppressed, the gate is unchanged):**", ...shown.map((x) => `${line(x)}${contradicts(x.r) ? ` · the flow contradicts it: ${wayOut(x.f.flow)}` : ""}`));
  const review = reviewLines(decisions);
  if (review.length) L.push("", "**Decisions to review:**", ...review.map((x) => `- ${x}`));
  L.push("<!-- /qagaze:decisions -->");
  return L.join("\n");
}

// ------------------------------------------------------------------ writing

export function formatDecision(meta, body) {
  const extra = Object.keys(meta).filter((k) => !FIELDS.includes(k));
  // match goes out as JSON (valid YAML flow style) so regexes keep their commas, colons and backslashes.
  const lines = [...FIELDS, ...extra].filter((k) => k in meta && meta[k] != null).map((k) => `${k}: ${k === "match" ? JSON.stringify(meta[k]) : yamlScalar(meta[k])}`);
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

function slugify(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
}

/** The finding a `<run>:<finding id>` target names: { finding, results, runDir }. */
export function findingFromRun(qaDir, target) {
  const i = target.lastIndexOf(":");
  const [run, fid] = [target.slice(0, i), target.slice(i + 1)];
  if (i < 1 || !fid) throw new UsageError(`"${target}": use <fingerprint> or <run>:<finding id> (e.g. latest:F2)`);
  const byId = path.join(qaDir, "reports", "runs", run);
  const runDir = run !== "latest" && existsSync(path.join(byId, "results.json")) ? byId : resolveRunDir(run);
  if (!existsSync(path.join(runDir, "judgments.json"))) throw new UsageError(`${runDir} has no judgments.json yet: judge the run first`);
  const results = readJson(path.join(runDir, "results.json"));
  const j = cleaner(qaDir).clean(readJson(path.join(runDir, "judgments.json"))); // as `qagaze report` files it
  if (!results || !Array.isArray(j?.findings)) throw new UsageError(`${runDir}: results.json or judgments.json is unreadable`);
  const finding = j.findings.find((f) => f?.id != null && String(f.id) === fid) ?? (/^\d+$/.test(fid) ? j.findings[Number(fid) - 1] : null);
  if (!finding) {
    const ids = j.findings.map((f, n) => f?.id ?? `${n + 1}`).join(", ");
    throw new UsageError(`no finding "${fid}" in ${path.basename(runDir)}${ids ? ` (findings: ${ids})` : " (no findings)"}`);
  }
  return { finding, results, runDir };
}

export const DECIDE_HELP = `qagaze decide <fingerprint | <run>:<finding id>> --kind <kind> --reason "..." [options]
qagaze decide --title <regex> [--category <c>] --kind <kind> --reason "..." [options]
qagaze decide --url <regex> --kind <kind> --reason "..." [options]

Record the user's ruling on a finding in qagaze/knowledge/decisions/<slug>.md (commit it).
  <fingerprint>        a bug id from \`qagaze bugs\`
  <run>:<finding id>   a finding of a judged run: run id, \`latest\` or a run dir; the finding's id (F2)
                       or its 1-based position
  --title <regex>      match findings whose title matches (case-insensitive); --category narrows it
                       (${CATEGORIES.join(", ")})
  --url <regex>        match network / console findings whose url, title or detail matches

  --kind      intended (the app is meant to do this) · ignore (not worth fixing) ·
              false-positive (the app is fine: the finding was wrong) ·
              accept-until (accepted for now: needs --expires)
  --reason    why, in the user's words (required)
  --expires   YYYY-MM-DD: the decision stops matching after that day and is listed to review
  --by        who decided (default: git user.name)
  --flows     only findings in these flows (comma-separated; crawl: the ones of a crawl)
  --id        the file's slug (default: from the finding's title)

\`qagaze report\` moves matching findings to "Accepted by decisions": they don't count toward the
findings or the verdict. A failed scripted check is never suppressed and the gate never changes; the
decision is shown next to it. It fails every run until the flow agrees with the ruling: change its spec
and rebuild its script. intended / ignore / false-positive set the bug's ledger status to
wontfix; one that's fixed stays fixed, and the decision counts if it comes back. For a false positive,
also note in knowledge/ why it looked like a bug, so the judge learns. Recording the same match again
updates that decision.`;

export function cmdDecide(argv) {
  const args = parseArgs(argv, { kind: "string", reason: "string", expires: "string", by: "string", flows: "list", title: "string", category: "string", url: "string", id: "string", help: "bool" }, { max: Infinity });
  if (args.help) return console.log(DECIDE_HELP), 0;
  const target = args._[0];
  if (args._.length > 1) throw new UsageError(`one target at a time (got ${args._.join(" ")})`);
  if (!DECISION_KINDS.includes(args.kind)) throw new UsageError(`--kind: one of ${DECISION_KINDS.join(", ")}`);
  if (!args.reason?.trim()) throw new UsageError('--reason "why" is required');
  if (args.expires != null && !isDate(args.expires)) throw new UsageError(`--expires ${args.expires}: not a date (YYYY-MM-DD)`);
  if (args.kind === "accept-until" && !args.expires) throw new UsageError("accept-until needs --expires YYYY-MM-DD");
  if (!target && !args.title && !args.url) throw new UsageError("give a <fingerprint>, <run>:<finding id>, --title <regex> or --url <regex> (qagaze decide --help)");
  if (target && (args.title || args.url || args.category)) throw new UsageError("a target already names the finding: drop --title / --url / --category");
  if (args.category && !args.title) throw new UsageError("--category goes with --title <regex>");
  const qaDir = findQaDir();
  return withLedger(qaDir, () => recordDecision(qaDir, target, args));
}

function recordDecision(qaDir, target, args) {
  const bugs = loadBugs(qaDir, { archived: true });

  let match;
  let title = null;
  let found = null;
  if (!target) {
    match = { ...(args.category ? { category: args.category } : {}), ...(args.title ? { title: args.title } : {}), ...(args.url ? { url: args.url } : {}) };
    title = args.title ? `Title matches /${args.title}/` : `URL matches /${args.url}/`;
  } else if (/^[0-9a-f]{12}$/.test(target)) {
    const bug = findBug(bugs, target);
    match = { fingerprint: bug?.id ?? target };
    title = bug?.meta.title ?? null;
    if (!title) console.log(c.yellow(`note: no bug ${target} in knowledge/bugs yet; the decision applies when a finding with that fingerprint shows up`));
  } else {
    found = findingFromRun(qaDir, target);
    match = { fingerprint: ledgerId(found.finding, found.results, bugs) };
    title = String(found.finding.title ?? "");
  }
  if (args.flows?.length) match.flows = args.flows;
  const { error } = checkDecision({ kind: args.kind, match, expires: args.expires });
  if (error) throw new UsageError(error);
  const unknown = (args.flows ?? []).filter((id) => id !== "crawl" && !listFlows(qaDir).some((f) => f.id === id));
  if (unknown.length) console.log(c.yellow(`note: no flow ${unknown.join(", ")} in qagaze/flows: the decision only matches findings in the flows it names`));
  if (args.expires && args.expires < today()) console.log(c.yellow(`note: --expires ${args.expires} is already past: the decision is recorded but won't match (it's listed to review)`));

  const dir = decisionsDir(qaDir);
  mkdirSync(dir, { recursive: true });
  const existing = loadDecisions(qaDir).find((d) => JSON.stringify(d.meta.match) === JSON.stringify(match));
  let id = existing?.id;
  if (!id) {
    const base = slugify(args.id ?? title) || `${args.kind}-${match.fingerprint ?? "rule"}`;
    id = base;
    for (let n = 2; existsSync(path.join(dir, `${id}.md`)); n++) id = `${base}-${n}`;
  } else if (args.id && args.id !== id) throw new UsageError(`a decision with this match exists already: ${existing.rel} (id ${id})`);
  const { clean, hits } = cleaner(qaDir);
  const meta = {
    id,
    kind: args.kind,
    ...(title ? { title } : {}),
    match,
    reason: clean(args.reason.trim()),
    by: args.by ?? git(["config", "user.name"], qaDir) ?? process.env.USER ?? "unknown",
    date: today(),
    ...(args.expires ? { expires: args.expires } : {}),
  };
  const body = existing?.body ?? `\n# ${title ?? id}\n\n<!-- Free text: context for this decision (links, who agreed). QAGaze reads only the front matter. -->\n`;
  const file = existing?.file ?? path.join(dir, `${id}.md`);
  writeFileSafe(file, formatDecision(meta, body));
  if (hits()) console.log(c.yellow("note: the reason had a secret value in it (.env.qa or the shell): it's [REDACTED] in the file, which is committed"));
  console.log(`${existing ? "updated" : "recorded"} decision ${id} (${args.kind}${args.expires ? ` until ${args.expires}` : ""}): ${path.relative(process.cwd(), file) || file}`);

  // The bug it names closes now (intended / ignore), so `qagaze bugs` agrees before the next report. One it closed
  // before opens again when the decision is only for now, or over already.
  const bug = match.fingerprint && bugs.get(match.fingerprint);
  if (bug) {
    const { status, decision } = bug.meta;
    const closes = WONTFIX_KINDS.has(args.kind) && !(args.expires < today());
    applyDecision(bug.meta, closes ? id : decision === id ? null : decision);
    if (bug.meta.decision !== decision) writeFileSafe(bug.file, formatBug(bug.meta, bug.body));
    if (bug.meta.status !== status) console.log(`bug ${bug.id}: ${status} → ${bug.meta.status}`);
    else if (closes && status === "fixed") console.log(`bug ${bug.id} is fixed: the decision counts if it comes back`);
  }
  const { source, flow } = found?.finding ?? { source: bug?.meta.source, flow: bug?.meta.flows?.[0] };
  if (source === "check")
    console.log(c.yellow(`note: this is a failed scripted check: the report shows the decision next to it but never suppresses it, and the gate doesn't change${WONTFIX_KINDS.has(args.kind) ? `. It fails every run until the flow agrees with you: ${wayOut(flow)}` : ""}`));
  console.log(`\`qagaze report${found ? ` ${shq(path.relative(process.cwd(), found.runDir) || ".")}` : ""}\` applies it`);
  return 0;
}

// ------------------------------------------------------------------ qagaze decisions

export const DECISIONS_HELP = `qagaze decisions [--json] · qagaze decisions --remove <id>

List the decisions in qagaze/knowledge/decisions/: id, kind, what they match, reason, who and when.
Expired ones (past --expires) are flagged EXPIRED: they no longer match and the report lists them under
"Decisions to review". Ones QAGaze can't read are flagged INVALID with the reason.

--remove <id>  take a decision back: deletes its file, and the bug it closed gets back the status it had.
               The finding counts again from the next \`qagaze report\`; for a rule (--title, --url) that's
               every finding it matches.`;

export function cmdDecisions(argv) {
  const args = parseArgs(argv, { json: "bool", remove: "string", help: "bool" });
  if (args.help) return console.log(DECISIONS_HELP), 0;
  const qaDir = findQaDir();
  if (args.remove !== undefined) return withLedger(qaDir, () => removeDecision(qaDir, args.remove));
  const all = loadDecisions(qaDir);
  if (args.json) return console.log(JSON.stringify(all.map((d) => ({ ...d.meta, file: d.rel, expired: d.expired, ...(d.error ? { error: d.error } : {}) })), null, 2)), 0;
  if (!all.length) return console.log("no decisions in qagaze/knowledge/decisions yet (`qagaze decide` records one)"), 0;
  for (const d of all) {
    const m = d.meta;
    const flag = d.error ? c.red(`INVALID: ${d.error}`) : d.expired ? c.red(`EXPIRED ${m.expires}`) : m.expires ? c.dim(`until ${m.expires}`) : "";
    console.log(`${d.id}  ${String(m.kind ?? "?").padEnd(12)} ${describeMatch(m.match)}  ${flag}`.trimEnd());
    console.log(c.dim(`    ${m.reason ?? ""}${m.by || m.date ? ` (${[m.by, m.date].filter(Boolean).join(", ")})` : ""}`));
  }
  return 0;
}

function removeDecision(qaDir, id) {
  const all = loadDecisions(qaDir);
  const d = all.find((x) => x.id === id);
  if (!d) throw new UsageError(`no decision "${id}"${all.length ? ` (decisions: ${all.map((x) => x.id).join(", ")})` : ""}`);
  unlinkSync(d.file);
  console.log(`removed decision ${d.id} (${d.meta.kind}): ${d.rel}`);
  for (const bug of loadBugs(qaDir).values()) {
    if (bug.meta.status !== "wontfix" || bug.meta.decision !== d.id) continue;
    applyDecision(bug.meta, null);
    writeFileSafe(bug.file, formatBug(bug.meta, bug.body));
    console.log(`bug ${bug.id}: wontfix → ${bug.meta.status}`);
  }
  return 0;
}
