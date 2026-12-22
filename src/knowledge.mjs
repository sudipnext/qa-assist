// The QA knowledge store, committed in the user's repo at qagaze/knowledge/.
//   knowledge/bugs/<fingerprint>.md  one file per bug: YAML front matter (owned by the CLI) + a Markdown
//                                    body (owned by the agent; only its Evidence list is refreshed)
// `qagaze report` updates the ledger once judgments.json validates; `qagaze bugs` lists it.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { c, findQaDir, parseArgs, readJson, sha12, UsageError } from "./util.mjs";

export const BUG_STATUSES = ["regressed", "open", "flaky", "wontfix", "fixed"]; // also the `bugs` listing order
/** Triage categories that aren't app bugs: they belong to "needs rebuild" and setup, not the ledger. */
const NOT_BUGS = new Set(["test-bug", "environment"]);
/** Run ids start with when the run started (YYYYMMDD-HHMMSS), so they sort by time. */
const RUN_ID_RE = /^\d{8}-\d{6}/;
/** Does the ledger keep a finding like this one (an app bug, not a script or setup problem)? */
export const inLedger = (finding) => !NOT_BUGS.has(finding?.category);
/** Bugs a passing flow can mark fixed. */
const FIXABLE = new Set(["open", "regressed"]);
const FIELDS = ["id", "title", "status", "severity", "category", "flows", "firstSeen", "lastSeen", "seenCount", "fixedIn", "decision"];
/** What `qagaze triage` writes on a bug: the team's call. A report never changes or drops these. */
export const TRIAGE_FIELDS = ["priority", "userSeverity", "triageNote", "triagedBy", "triagedAt"];
export const PRIORITIES = ["p0", "p1", "p2", "p3"];
const SEVERITY_ORDER = ["blocker", "major", "minor", "info"];
const EVIDENCE_NOTE = "<!-- QAGaze refreshes this list on every report: the evidence of the latest run that saw the bug -->";

/** The team's triage on a bug's front matter; a value that isn't valid (a hand edit) counts as not set. */
export function triageMeta(meta) {
  return {
    priority: PRIORITIES.includes(meta?.priority) ? meta.priority : null,
    userSeverity: SEVERITY_ORDER.includes(meta?.userSeverity) ? meta.userSeverity : null,
    triageNote: meta?.triageNote != null ? String(meta.triageNote) : null,
  };
}

/** A bug's severity for people: the one a person set, else the agent's. */
export const bugSeverity = (meta) => triageMeta(meta).userSeverity ?? meta?.severity ?? null;

const pickTriage = (meta) => Object.fromEntries(TRIAGE_FIELDS.filter((k) => meta?.[k] != null).map((k) => [k, meta[k]]));
const dropTriage = (meta) => Object.fromEntries(Object.entries(meta).filter(([k]) => !TRIAGE_FIELDS.includes(k)));

// ------------------------------------------------------------------ fingerprints

/**
 * Text with the parts that change between runs taken out: case, timestamps, uuids, hex and random ids,
 * query strings, numbers and quotes. Two sightings of the same bug normalize to the same text.
 */
export function normalizeText(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?/g, " ") // ISO dates/times
    .replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:\s?[ap]\.?m\.?\b)?/g, " ") // clock times
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, " ") // uuids
    .replace(/\?[^\s"'`)\]}>]+/g, " ") // query strings
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/g, " ") // hex ids, shas
    .replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{8,}\b/g, " ") // random ids (nanoid, cuid…)
    .replace(/\d+/g, " ")
    .replace(/["'`‘’“”«»]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A finding's fingerprint: sha12 of `flow | category | text`. The text is the title for agent, network and
 * console findings; for a failed scripted check (`source: check`) it's the spec step number and the first
 * line of the assertion error, so a reworded title still matches.
 */
export function fingerprint(finding, results) {
  return sha12(`${finding.flow ?? ""}|${finding.category ?? ""}|${fingerprintText(finding, results)}`);
}

export function fingerprintText(finding, results) {
  if (finding.source === "check" && finding.flow != null && finding.step != null) {
    const s = results?.flows?.find((f) => f.id === finding.flow)?.steps.find((x) => x.index === finding.step);
    const err = String(s?.error ?? "").split("\n").find((l) => l.trim());
    if (s && err) {
      const where = typeof s.specStep === "number" ? `step ${s.specStep}` : `step ${normalizeText(s.name)}`;
      return `${where}: ${normalizeText(err)}`;
    }
  }
  return normalizeText(finding.title);
}

// ------------------------------------------------------------------ bug files

/** Parse the front matter qagaze writes: one `key: value` per line, values in JSON (a YAML subset). */
export function parseBug(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let parent = null; // a `key:` with no value, then indented `  sub: value` lines (one level of block mapping)
  for (const line of m[1].split(/\r?\n/)) {
    const sub = parent && /^\s+([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (sub) {
      meta[parent] = { ...(meta[parent] ?? {}), [sub[1]]: yamlValue(sub[2].trim()) };
      continue;
    }
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    parent = null;
    if (!kv) continue;
    meta[kv[1]] = yamlValue(kv[2].trim());
    if (kv[2].trim() === "") parent = kv[1];
  }
  return { meta, body: text.slice(m[0].length) };
}

function yamlValue(v) {
  if (v === "" || v === "~" || v === "null") return null;
  try {
    return JSON.parse(v);
  } catch {}
  if (/^\[.*\]$/.test(v)) return v.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  if (/^\{.*\}$/.test(v)) {
    const o = {};
    for (const part of v.slice(1, -1).split(",")) {
      const i = part.indexOf(":");
      if (i > 0) o[part.slice(0, i).trim().replace(/^["']|["']$/g, "")] = yamlValue(part.slice(i + 1).trim());
    }
    return o;
  }
  return v.replace(/^'(.*)'$/, "$1");
}

export function formatBug(meta, body) {
  const extra = Object.keys(meta).filter((k) => !FIELDS.includes(k));
  const lines = [...FIELDS, ...extra].filter((k) => k in meta).map((k) => `${k}: ${yamlScalar(meta[k])}`);
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

export function yamlScalar(v) {
  if (v == null) return "null";
  if (typeof v === "string") return /^[a-z][a-z0-9-]*$/.test(v) && !["null", "true", "false", "yes", "no", "on", "off"].includes(v) ? v : JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(yamlScalar).join(", ")}]`;
  if (typeof v === "object") return `{ ${Object.entries(v).map(([k, x]) => `${k}: ${yamlScalar(x)}`).join(", ")} }`;
  return String(v);
}

function newBody(title) {
  return `# ${title}

## Repro
<!-- How to reproduce it, in user steps. The agent writes this; QAGaze never overwrites it. -->

## Root cause
<!-- What's wrong in the app (file, function, request), once known. -->

## Evidence
`;
}

/** Replace the list under "## Evidence" (or add the section); the rest of the body is left alone. */
export function refreshEvidence(body, paths) {
  const list = [EVIDENCE_NOTE, ...(paths.length ? paths.map((p) => `- \`${p}\``) : ["- (none recorded)"])].join("\n");
  const m = /^## Evidence[^\n]*\n/m.exec(body);
  if (!m) return `${body.replace(/\s*$/, "")}\n\n## Evidence\n${list}\n`;
  const start = m.index + m[0].length;
  const next = body.slice(start).search(/^## /m);
  const end = next < 0 ? body.length : start + next;
  return `${body.slice(0, start)}${list}\n${next < 0 ? "" : "\n"}${body.slice(end)}`;
}

export function bugsDir(qaDir) {
  return path.join(qaDir, "knowledge", "bugs");
}

/** Fixed bugs moved out of the ledger by `qagaze knowledge --check --apply`. */
export function archiveDir(qaDir) {
  return path.join(qaDir, "knowledge", "archive");
}

export function loadBugs(qaDir) {
  const dir = bugsDir(qaDir);
  const bugs = new Map();
  if (!existsSync(dir)) return bugs;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".md")).sort()) {
    const file = path.join(dir, name);
    const text = readFileSync(file, "utf8");
    const { meta, body } = parseBug(text);
    const id = meta.id ?? name.slice(0, -3);
    bugs.set(id, { id, file, meta: { ...meta, id }, body, text });
  }
  return bugs;
}

// ------------------------------------------------------------------ ledger update

/** qagaze/ for a run dir (<qa>/reports/runs/<id>), or null when the run isn't inside one. */
export function qaDirOfRun(runDir) {
  const qa = path.resolve(runDir, "..", "..", "..");
  return existsSync(path.join(qa, "qa.config.json")) ? qa : null;
}

/** Why a run must not touch the ledger (a build run), or null. */
export function ledgerSkipReason(run) {
  if (run?.reuse) return "build run (reused state)";
  if (run?.frozen === false) return "not a frozen run";
  return null;
}

/**
 * Update knowledge/bugs from a run's validated judgments. Idempotent per run: <run>/ledger.json keeps the
 * front matter each bug had before this run touched it, so re-reporting a re-judged run starts from there.
 * A bug a later run has touched since is left as that run put it: re-reporting an old run never reopens,
 * fixes or recounts it.
 * `decided`: fingerprint -> id of an active `intended` / `ignore` decision; those bugs become wontfix (and go
 * back to open once no decision covers them).
 * Returns the ledger: { run, findings: [{ index, fingerprint, status, file } | null], fixed, counts }.
 */
export function updateLedger({ qaDir, runDir, results, judgments, decided = new Map() }) {
  const run = results.run;
  const ledgerPath = path.join(runDir, "ledger.json");
  const dir = bugsDir(qaDir);
  const bugs = loadBugs(qaDir);
  const runDate = run.startedAt ?? null;
  const seenAt = { run: run.id, date: runDate, sha: run.sha ? String(run.sha).slice(0, 12) : null };

  // Undo this run's earlier update (same run reported again), unless a later run has touched the bug since.
  const prior = readJson(ledgerPath);
  const again = prior?.run === run.id;
  const before = {};
  const later = new Map(); // fingerprint -> what this run's earlier report called it, for bugs a later run touched
  const calledThen = new Map((again ? prior.findings ?? [] : []).filter(Boolean).map((x) => [x.fingerprint, x.status]));
  if (again) {
    for (const [id, was] of Object.entries(prior.before ?? {})) {
      const bug = bugs.get(id);
      if (!bug) continue;
      before[id] = was;
      // The run that touched a bug last: the one that fixed it when it's fixed, else the one that last saw it.
      const last = bug.meta.status === "fixed" ? bug.meta.fixedIn : bug.meta.lastSeen?.run;
      if (last !== run.id) {
        later.set(id, calledThen.get(id) ?? "recurring");
        continue;
      }
      // Triage given since that report is the team's, not this run's: it stays as it is now.
      bug.triage = pickTriage(bug.meta);
      if (was) bug.meta = { ...dropTriage(was), ...bug.triage };
      else bug.created = true; // created by this run: rebuilt below if still found, else removed
    }
  }
  const remember = (id) => {
    if (!(id in before)) before[id] = bugs.get(id) && !bugs.get(id).created ? { ...bugs.get(id).meta } : null;
  };
  const newer = (bug) => runDate && bug.meta.lastSeen?.date && bug.meta.lastSeen.date > runDate;

  const findings = Array.isArray(judgments?.findings) ? judgments.findings : [];
  const byId = new Map(); // fingerprint -> { status, evidence: Set, flows: Set, finding }
  const out = findings.map((f, index) => {
    if (NOT_BUGS.has(f.category)) return null;
    const id = fingerprint(f, results);
    let hit = byId.get(id);
    if (!hit) {
      hit = { id, evidence: new Set(), flows: new Set(), finding: f };
      byId.set(id, hit);
    }
    for (const e of f.evidence ?? []) hit.evidence.add(e);
    if (f.flow) hit.flows.add(f.flow);
    return { index, fingerprint: id };
  });

  // A bug `knowledge --check --apply` archived comes back (as regressed) when it's found again.
  for (const id of byId.keys()) {
    if (bugs.has(id)) continue;
    const archived = path.join(archiveDir(qaDir), `${id}.md`);
    if (!existsSync(archived)) continue;
    if (again && id in (prior.before ?? {})) {
      before[id] = prior.before[id]; // archived after this run's report: it stays there
      later.set(id, calledThen.get(id) ?? "recurring");
      continue;
    }
    const { meta, body } = parseBug(readFileSync(archived, "utf8"));
    bugs.set(id, { id, file: path.join(dir, `${id}.md`), meta: { ...meta, id }, body, text: null, archived });
  }

  // A decision closes the bug (wontfix); one that expired or was deleted reopens it.
  const applyDecision = (m, id) => {
    if (decided.has(id)) {
      m.status = "wontfix";
      m.decision = decided.get(id);
    } else if (m.status === "wontfix" && m.decision) {
      m.status = "open";
      delete m.decision;
    }
  };
  // Fixed by a run that started after this one (run ids start with their time): seen here, but not regressed.
  const fixedLater = (m) => m.status === "fixed" && RUN_ID_RE.test(m.fixedIn) && RUN_ID_RE.test(run.id) && m.fixedIn > run.id;

  for (const hit of byId.values()) {
    const f = hit.finding;
    remember(hit.id);
    let bug = bugs.get(hit.id);
    if (later.has(hit.id)) {
      hit.status = later.get(hit.id);
      if (bug && bug.meta.status !== "fixed") {
        applyDecision(bug.meta, hit.id);
        bug.touched = true;
      }
      continue;
    }
    if (bug?.created) bug = { ...bug, meta: null };
    const evidence = [...hit.evidence].map((e) => path.relative(qaDir, path.resolve(runDir, e)).split(path.sep).join("/"));
    if (!bug?.meta) {
      hit.status = "new";
      const meta = {
        id: hit.id,
        title: String(f.title),
        status: decided.has(hit.id) ? "wontfix" : f.category === "flaky" ? "flaky" : "open",
        severity: f.severity,
        category: f.category,
        flows: [...hit.flows].sort(),
        firstSeen: seenAt,
        lastSeen: seenAt,
        seenCount: 1,
        fixedIn: null,
        ...(decided.has(hit.id) ? { decision: decided.get(hit.id) } : {}),
        ...(bugs.get(hit.id)?.triage ?? {}),
      };
      const existing = bugs.get(hit.id);
      const body = existing?.body ?? newBody(String(f.title));
      bugs.set(hit.id, { id: hit.id, file: path.join(dir, `${hit.id}.md`), meta, body: refreshEvidence(body, evidence), text: existing?.text ?? null, created: false, touched: true });
      continue;
    }
    const m = bug.meta;
    if (m.status === "fixed" && !fixedLater(m)) {
      hit.status = "regressed";
      m.status = "regressed";
    } else hit.status = "recurring";
    applyDecision(m, hit.id);
    m.severity = f.severity;
    m.flows = [...new Set([...(m.flows ?? []), ...hit.flows])].sort();
    m.seenCount = (Number(m.seenCount) || 0) + 1;
    if (!newer(bug)) {
      m.lastSeen = seenAt;
      bug.body = refreshEvidence(bug.body, evidence);
    }
    bug.touched = true;
  }

  // Fixed: an open or regressed bug whose flow passed in this run and wasn't found again.
  const passed = new Set(results.flows.filter((f) => f.status === "passed").map((f) => f.id));
  const fixed = [];
  for (const x of again ? prior.fixed ?? [] : []) if (later.has(x.fingerprint) && !byId.has(x.fingerprint)) fixed.push(x);
  for (const bug of bugs.values()) {
    if (bug.created || later.has(bug.id) || byId.has(bug.id) || !FIXABLE.has(bug.meta.status) || newer(bug)) continue;
    if (!(bug.meta.flows ?? []).some((id) => passed.has(id))) continue;
    remember(bug.id);
    bug.meta.status = "fixed";
    bug.meta.fixedIn = run.id;
    bug.touched = true;
    fixed.push({ fingerprint: bug.id, title: bug.meta.title, flows: bug.meta.flows ?? [], file: `knowledge/bugs/${bug.id}.md` });
  }

  mkdirSync(dir, { recursive: true });
  const removed = [];
  for (const bug of bugs.values()) {
    if (bug.created) {
      // Created by an earlier report of this run and no longer among its findings: drop it unless the agent
      // wrote in it or a person triaged it.
      const untouched = !Object.keys(bug.triage ?? {}).length && bug.body.replace(/^## Evidence[\s\S]*$/m, "") === newBody(bug.meta.title).replace(/^## Evidence[\s\S]*$/m, "");
      if (untouched) unlinkSync(bug.file), removed.push(bug.id);
      continue;
    }
    if (!bug.touched && !(bug.id in before)) continue;
    const text = formatBug(bug.meta, bug.body);
    if (text !== bug.text) writeFileSync(bug.file, text);
    if (bug.archived && existsSync(bug.archived)) unlinkSync(bug.archived);
  }
  for (const id of removed) delete before[id];

  const statusOf = new Map([...byId.values()].map((h) => [h.id, h.status]));
  const ledgerFindings = out.map((x) => (x ? { ...x, status: statusOf.get(x.fingerprint), file: `knowledge/bugs/${x.fingerprint}.md`, seenCount: bugs.get(x.fingerprint)?.meta.seenCount } : null));
  const counts = { new: 0, recurring: 0, regressed: 0, fixed: fixed.length };
  for (const s of statusOf.values()) counts[s]++;
  const ledger = { run: run.id, findings: ledgerFindings, fixed, counts, before };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return ledger;
}

/** "1 new · 2 recurring · 0 regressed · 1 fixed since last run" */
export function ledgerLine(l) {
  return `${l.counts.new} new · ${l.counts.recurring} recurring · ${l.counts.regressed} regressed · ${l.counts.fixed} fixed since last run`;
}

export const LEDGER_LABEL = { new: "New", recurring: "Recurring", regressed: "Regressed" };

/** The bug-ledger block of report.md (between markers, refreshed by `qagaze report`). */
export function ledgerMarkdown(ledger, findings) {
  const L = ["<!-- qagaze:ledger (refreshed by `qagaze report`; edit outside these markers) -->", `**Bug ledger:** ${ledgerLine(ledger)}`];
  const rows = ledger.findings
    .map((x, i) => x && { x, f: findings[i] })
    .filter(Boolean)
    .filter((r, i, all) => all.findIndex((o) => o.x.fingerprint === r.x.fingerprint) === i);
  if (rows.length) L.push("", ...rows.map(({ x, f }) => `- **[${LEDGER_LABEL[x.status]}${x.status === "recurring" && x.seenCount > 1 ? ` ×${x.seenCount}` : ""}]**${f.priority ? ` ${f.priority.toUpperCase()}` : ""} ${f.title}${f.flow ? ` (${f.flow})` : ""} \`${x.file}\``));
  if (ledger.fixed.length) L.push("", "**Fixed since last run:**", ...ledger.fixed.map((b) => `- ${b.title}${b.flows.length ? ` (${b.flows.join(", ")})` : ""} \`${b.file}\``));
  L.push("<!-- /qagaze:ledger -->");
  return L.join("\n");
}

/** Put the ledger block into an existing report.md (replacing an earlier one); returns the new text. */
export function withLedgerBlock(md, block) {
  return withBlock(md, block, "ledger");
}

/**
 * Put a `<!-- qagaze:<name> -->` block into Markdown (replacing an earlier one), before "Full report:" or at the end.
 * Blocks written before 0.6 say `qa-assist:<name>` (QAGaze's old name): they are found and replaced too.
 */
export function withBlock(md, block, name) {
  const re = new RegExp(`<!-- (?:qagaze|qa-assist):${name}[\\s\\S]*?<!-- \\/(?:qagaze|qa-assist):${name} -->`);
  if (re.test(md)) return md.replace(re, () => block);
  const full = /^Full report:/m.exec(md);
  if (full) return `${md.slice(0, full.index)}${block}\n\n${md.slice(full.index)}`;
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}

// ------------------------------------------------------------------ qagaze bugs

export const BUGS_HELP = `qagaze bugs [--status open,regressed] [--json]

List the bug ledger (qagaze/knowledge/bugs/), one line per bug: id (fingerprint), status, severity
(the one a person set with \`qagaze triage\`, else the agent's), priority when it has one, title, flows,
how often and when it was last seen. Sorted by status, priority, severity. --status filters (${BUG_STATUSES.join(", ")}).`;

export function cmdBugs(argv) {
  const args = parseArgs(argv, { status: "list", json: "bool", help: "bool" });
  if (args.help) return console.log(BUGS_HELP), 0;
  for (const s of args.status ?? []) if (!BUG_STATUSES.includes(s)) throw new UsageError(`--status: one of ${BUG_STATUSES.join(", ")}`);
  const qaDir = findQaDir();
  const prio = (b) => (PRIORITIES.indexOf(b.meta.priority) + PRIORITIES.length + 1) % (PRIORITIES.length + 1); // no priority: last
  const order = (b) => [BUG_STATUSES.indexOf(b.meta.status), prio(b), SEVERITY_ORDER.indexOf(bugSeverity(b.meta))];
  const bugs = [...loadBugs(qaDir).values()]
    .filter((b) => !args.status?.length || args.status.includes(b.meta.status))
    .sort((a, b) => {
      const [x, y] = [order(a), order(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || String(b.meta.lastSeen?.date ?? "").localeCompare(String(a.meta.lastSeen?.date ?? ""));
    });
  if (args.json) return console.log(JSON.stringify(bugs.map((b) => b.meta), null, 2)), 0;
  if (!bugs.length) return console.log(args.status?.length ? `no ${args.status.join("/")} bugs in qagaze/knowledge/bugs` : "no bugs in qagaze/knowledge/bugs yet (`qagaze report` records them)"), 0;
  const tone = { open: c.red, regressed: c.red, flaky: c.yellow, wontfix: c.dim, fixed: c.green };
  for (const b of bugs) {
    const m = b.meta;
    const seen = `seen ${m.seenCount ?? "?"}× · last ${m.lastSeen?.run ?? "?"}${m.status === "fixed" && m.fixedIn ? ` · fixed in ${m.fixedIn}` : ""}`;
    console.log(`${b.id}  ${(tone[m.status] ?? String)(String(m.status ?? "?").padEnd(9))} ${String(bugSeverity(m) ?? "?").padEnd(7)} ${triageMeta(m).priority ? `${m.priority.toUpperCase()} ` : ""}${m.title ?? ""}${m.flows?.length ? c.dim(` (${m.flows.join(", ")})`) : ""}  ${c.dim(seen)}`);
  }
  return 0;
}
