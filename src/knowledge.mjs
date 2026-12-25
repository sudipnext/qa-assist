// The QA knowledge store, committed in the user's repo at qagaze/knowledge/.
//   knowledge/bugs/<fingerprint>.md  one file per bug: YAML front matter (owned by the CLI) + a Markdown
//                                    body (owned by the agent; only its Evidence list is refreshed)
// `qagaze report` updates the ledger once judgments.json validates; `qagaze bugs` lists it.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { listFlows } from "./flows.mjs";
import { isLocalUrl } from "./modes.mjs";
import { scrubText } from "./scrub.mjs";
import { c, fileWorks, findQaDir, loadConfig, parseArgs, parseEnvFile, readJson, secretValues, sha12, UsageError, writeFileSafe } from "./util.mjs";

export const BUG_STATUSES = ["regressed", "open", "flaky", "wontfix", "fixed"]; // also the `bugs` listing order
export const CATEGORIES = ["product-bug", "visual", "content", "ux", "accessibility", "performance", "network", "console", "test-bug", "environment", "flaky"];
/** Triage categories that aren't app bugs: they belong to "needs rebuild" and setup, not the ledger. */
const NOT_BUGS = new Set(["test-bug", "environment"]);
/** Run ids start with when the run started (YYYYMMDD-HHMMSS), so they sort by time. */
const RUN_ID_RE = /^\d{8}-\d{6}/;
/** Does the ledger keep a finding like this one (an app bug, not a script or setup problem)? */
export const inLedger = (finding) => !NOT_BUGS.has(finding?.category);
/** Bugs a run can mark fixed. */
const FIXABLE = new Set(["open", "regressed"]);
/** Categories only someone looking at the screenshots can judge. */
const LOOKS = new Set(["visual", "ux"]);
/**
 * Front matter, in this order. What decides when a bug counts as fixed: `source` (check: a scripted check proves
 * it; else the agent has to say so), `steps` (where in its flows it was seen, see placeOf), `page` and `linkedFrom`
 * (crawl bugs), `env` (--env) and `baseUrl` of the run that saw it last. `received` is what a failed check got.
 * `aliases`: other fingerprints this bug answers to.
 * `statusBefore`: the status it goes back to when the `decision` that closed it is taken back.
 */
const FIELDS = ["id", "title", "status", "severity", "category", "source", "page", "linkedFrom", "flows", "steps", "env", "baseUrl", "firstSeen", "lastSeen", "seenCount", "fixedIn", "fixedAt", "received", "aliases", "decision", "statusBefore"];
/** What `qagaze triage` writes on a bug: the team's call. A report never changes or drops these. */
export const TRIAGE_FIELDS = ["priority", "userSeverity", "triageNote", "triagedBy", "triagedAt"];
export const PRIORITIES = ["p0", "p1", "p2", "p3"];
const SEVERITY_ORDER = ["blocker", "major", "minor", "info"];
const EVIDENCE_NOTE = "<!-- QAGaze refreshes this list on every report: the evidence of the latest run that saw the bug (local files: reports/ isn't committed) -->";
/** What QAGaze itself wrote under "## Evidence": the note and its list. Lines a person added around them aren't. */
const OWN_EVIDENCE = /<!-- QAGaze refreshes[^\n]*-->\r?\n(?:- (?:`[^`\n]*`|\(none recorded\))[ \t]*(?:\r?\n|$))*/;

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

/** The order bugs are listed in: status, the team's priority, severity, then the last seen first. */
export function compareBugs(a, b) {
  const at = (list, x) => (list.indexOf(x) + list.length + 1) % (list.length + 1); // not in the list: last
  const by = (m) => [at(BUG_STATUSES, m.status), at(PRIORITIES, m.priority), at(SEVERITY_ORDER, bugSeverity(m))];
  const [x, y] = [by(a.meta), by(b.meta)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || String(b.meta.lastSeen?.date ?? "").localeCompare(String(a.meta.lastSeen?.date ?? ""));
}

const pickTriage = (meta) => Object.fromEntries(TRIAGE_FIELDS.filter((k) => meta?.[k] != null).map((k) => [k, meta[k]]));
const dropTriage = (meta) => Object.fromEntries(Object.entries(meta).filter(([k]) => !TRIAGE_FIELDS.includes(k)));

// ------------------------------------------------------------------ what people and agents write

/** Fields that hold one of QAGaze's own words, a number or a path. */
const NOT_TEXT = new Set(["id", "flow", "step", "severity", "category", "source", "verdict", "matches_spec", "confidence", "result", "finding", "fixed", "screenshot", "evidence", "suppressed", "decision"]);
/** Demo passwords no report can do without ("the password field"). They hide nothing either. */
const EVERYDAY = /^(?:pass(?:word)?|secret|admin|root|user|guest|demo|test|login)$/i;
/** Page text quoted in a title could clear the terminal or colour it. */
const plain = (s) => stripVTControlCharacters(String(s)).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/g, "");

/**
 * knowledge/ is committed and report.html gets shared, so a secret of .env.qa or the shell that someone quotes must not
 * get there. Returns { clean(value), hits() }: clean() redacts a text, or every text in an object; hits() counts them.
 */
export function cleaner(qaDir) {
  const secrets = secretValues(parseEnvFile(path.join(qaDir, ".env.qa")), loadConfig(qaDir), { env: process.env, flows: listFlows(qaDir) }).filter((v) => !EVERYDAY.test(v));
  let hits = 0;
  const clean = (v, key) => {
    if (Array.isArray(v)) return v.map((x) => clean(x, key));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, k)]));
    if (typeof v !== "string" || NOT_TEXT.has(key)) return v;
    const { text, redactions } = scrubText(v, secrets);
    hits += redactions;
    return plain(key === "title" ? text.replace(/\s+/g, " ") : text);
  };
  return { clean: (v) => clean(v), hits: () => hits };
}

// ------------------------------------------------------------------ fingerprints

// "returns 404" and "returns 500" are different failures, 500 and 502 the same one. Only a number after a word like
// these is a status: "432 items" isn't.
const STATUS_RE = /(\b(?:https?|status(?: code)?:?|returns?|returned|answers?|answered|responds? with|responded with|gives)\s+|→\s*)([45])\d\d\b/g;

/**
 * Text with the parts that change between runs taken out: case, timestamps, uuids, hex and random ids,
 * query strings, numbers and quotes. Two sightings of the same bug normalize to the same text.
 * `statuses: false` drops HTTP status codes like any other number (what 0.6.0 did).
 */
export function normalizeText(s, { statuses = true } = {}) {
  const text = String(s ?? "")
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?/g, " ") // ISO dates/times
    .replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:\s?[ap]\.?m\.?\b)?/g, " ") // clock times
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, " ") // uuids
    .replace(/\?[^\s"'`)\]}>]+/g, " ") // query strings
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/g, " ") // hex ids, shas
    .replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{8,}\b/g, " "); // random ids (nanoid, cuid…)
  return (statuses ? text.replace(STATUS_RE, (_, word, d) => `${word}${d === "4" ? "client-error" : "server-error"}`) : text)
    .replace(/\d+/g, " ")
    .replace(/["'`‘’“”«»]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A finding's fingerprint: sha12 of `flow | category | text`. The text is the title for agent, network and
 * console findings; for a failed scripted check (`source: check`) it's the spec step number and the failure:
 * the first line of the assertion error and the element it names, so a reworded title still matches. A step
 * can have several failures (expect.soft): a finding's `assertion` (the check's message) names its own.
 */
export function fingerprint(finding, results) {
  return idOf(finding, fingerprintText(finding, results));
}
const idOf = (finding, text) => sha12(`${finding.flow ?? ""}|${finding.category ?? ""}|${text}`);

export function fingerprintText(finding, results) {
  const s = checkStep(finding, results);
  if (!s) return normalizeText(finding.title);
  if (finding.assertion) return `${whereOf(s, results)}: ${normalizeText(finding.assertion)}`;
  const lines = failureLines(finding, s);
  if (results.run?.kind === "crawl") return `${whereOf(s, results)}: ${normalizeText(lines[0].replace(/ \(linked from [^)]*\)/, ""))}`;
  // "locator.click: Timeout" and "expect(locator).toBeVisible() failed" name no element: a later line does.
  const locator = lines.map((l) => /^\s*(?:Locator:|-?\s*waiting for)\s*((?:locator|getBy|frameLocator)\S.*)$/.exec(l)?.[1]).find(Boolean);
  return `${whereOf(s, results)}: ${normalizeText(lines[0])}${locator && !lines[0].includes(locator) ? ` ${normalizeText(locator)}` : ""}`;
}

/** The failed step a `source: check` finding is about, or null (then the title is all there is). */
function checkStep(finding, results) {
  if (finding.source !== "check" || finding.flow == null || finding.step == null) return null;
  const s = results?.flows?.find((f) => f.id === finding.flow)?.steps.find((x) => x.index === finding.step);
  return s && String(s.error ?? "").trim() ? s : null;
}

/** The lines of a step's error that are about the finding: the failure its `assertion` names, else the first one. */
function failureLines(finding, s) {
  const all = String(s.error).split(/\n(?=soft assertion: )/).map((x) => x.split("\n").filter((l) => l.trim())).filter((x) => x.length);
  const flat = (x) => String(x).replace(/\s+/g, " ").toLowerCase();
  return (finding.assertion && all.find((x) => flat(x.join(" ")).includes(flat(finding.assertion)))) || all[0];
}

/** A crawled page's path: its step is named "<n>. <path>", and n changes whenever a page is added before it. */
const pageOf = (s) => String(s.name).replace(/^\d+\.\s*/, "");

function whereOf(s, results) {
  if (results.run?.kind === "crawl") return `page ${pageOf(s)}`;
  return typeof s.specStep === "number" ? `step ${s.specStep}` : `step ${normalizeText(s.name)}`;
}

/**
 * Fingerprints the same bug may be filed under: without its `assertion`, and as 0.6.0 made them (the first line
 * of the step's error, the position of a crawled page, no status codes). They were coarser, so whoever looks
 * one up also compares the title.
 */
export function olderFingerprints(finding, results) {
  const out = finding.assertion ? [fingerprint({ ...finding, assertion: undefined }, results)] : [];
  const s = checkStep(finding, results);
  const old = (x) => normalizeText(x, { statuses: false });
  out.push(idOf(finding, s ? `${typeof s.specStep === "number" ? `step ${s.specStep}` : `step ${old(s.name)}`}: ${old(String(s.error).split("\n").find((l) => l.trim()))}` : old(finding.title)));
  return out;
}

/** The bug a fingerprint names: its id, or one of its `aliases`. */
export function findBug(bugs, fp) {
  return bugs.get(fp) ?? [...bugs.values()].find((b) => Array.isArray(b.meta.aliases) && b.meta.aliases.includes(fp));
}

/**
 * The id a finding has in the ledger (`bugs`, from loadBugs): its fingerprint when the bug is new. A bug with the
 * same title is the same one when it's filed under an older fingerprint, or was seen in this flow before: the
 * step got another number, the category was judged differently, `alsoAt` names the flows in another order. The
 * crawl walks through every flow's pages, so what it saw and what a flow sees are one bug too.
 * A failed check is the same bug whatever its title, also the first time after 0.6.0 filed it (no `source` yet):
 * its fingerprint was the step's first failure. An `assertion` says that the step has more than one bug.
 */
export function ledgerId(finding, results, bugs) {
  const fp = fingerprint(finding, results);
  const known = findBug(bugs, fp);
  if (known) return known.id;
  const title = normalizeText(finding.title);
  const same = (b) => b && normalizeText(b.meta.title) === title;
  const anyTitle = checkStep(finding, results) && !finding.assertion;
  const older = olderFingerprints(finding, results).map((x) => findBug(bugs, x)).find((b) => same(b) || (anyTitle && b && !b.meta.source));
  if (older) return older.id;
  const { flow } = finding;
  const near = (b) => {
    const flows = asList(b.meta.flows);
    // A failed check of the crawl is its page: "Broken link" on two pages is two bugs.
    if (finding.source === "check") return flow !== "crawl" && flows.includes(flow);
    return flows.includes(flow) || (flow === "crawl" ? flows.length > 0 : flow != null && flows.includes("crawl"));
  };
  const seen = [...bugs.values()].filter((b) => near(b) && same(b));
  return (seen.find((b) => b.meta.status !== "fixed") ?? seen[0])?.id ?? fp;
}
const asList = (v) => (Array.isArray(v) ? v : []);

// ------------------------------------------------------------------ bug files

/** Parse the front matter qagaze writes: one `key: value` per line, values in JSON (a YAML subset). */
export function parseBug(text) {
  text = text.replace(/^\uFEFF/, ""); // a byte order mark would hide the front matter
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
  return v.replace(/^'(.*)'$/, "$1").replace(/^"((?:[^"\\]|\\.)*)"$/, "$1"); // "\d+" isn't JSON, but people write it
}

export function formatBug(meta, body) {
  const extra = Object.keys(meta).filter((k) => !FIELDS.includes(k));
  const lines = [...FIELDS, ...extra].filter((k) => k in meta).map((k) => `${k}: ${k === "env" || k === "steps" ? JSON.stringify(meta[k]) : yamlScalar(meta[k])}`); // these may hold commas: JSON is YAML too
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

export function yamlScalar(v) {
  if (v == null) return "null";
  if (typeof v === "string") return /^[a-z][a-z0-9-]*$/.test(v) && !["null", "true", "false", "yes", "no", "on", "off"].includes(v) ? v : JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(yamlScalar).join(", ")}]`;
  if (typeof v === "object") return `{ ${Object.entries(v).map(([k, x]) => `${k}: ${yamlScalar(x)}`).join(", ")} }`;
  return String(v);
}

/** A new bug's file: the repro steps and the cause the finding already gives, else a note for the agent to fill in. */
function newBody(title, finding = {}) {
  const repro = asList(finding.repro).filter((x) => String(x).trim());
  return `# ${title}

## Repro
${repro.length ? repro.map((x, i) => `${i + 1}. ${String(x).trim().replace(/^\d+[.)]\s*/, "")}`).join("\n") : "<!-- How to reproduce it, in user steps. The agent writes this; QAGaze never overwrites it. -->"}

## Root cause
${String(finding.cause ?? "").trim() || "<!-- What's wrong in the app (file, function, request), once known. -->"}

## Evidence
`;
}
/** What a bug file says besides QAGaze's own evidence list, to tell whether anyone has written in it. */
const bodyHash = (body) => sha12(body.replace(OWN_EVIDENCE, ""));

/** Replace QAGaze's own list under "## Evidence" (or add the section); the rest of the body is left alone. */
export function refreshEvidence(body, paths) {
  const list = `${[EVIDENCE_NOTE, ...(paths.length ? paths.map((p) => `- \`${p}\``) : ["- (none recorded)"])].join("\n")}\n`;
  if (OWN_EVIDENCE.test(body)) return body.replace(OWN_EVIDENCE, () => list);
  const m = /^(## Evidence[^\n]*)(?:\n|$)(?:- `[^`\n]*`[ \t]*(?:\r?\n|$))*/m.exec(body);
  if (!m) return `${body.replace(/\s*$/, "")}\n\n## Evidence\n${list}`;
  const rest = body.slice(m.index + m[0].length);
  return `${body.slice(0, m.index)}${m[1]}\n${list}${rest && !/^\r?\n/.test(rest) ? "\n" : ""}${rest}`;
}

export function bugsDir(qaDir) {
  return path.join(qaDir, "knowledge", "bugs");
}

/** Fixed bugs moved out of the ledger by `qagaze knowledge --check --apply`. */
export function archiveDir(qaDir) {
  return path.join(qaDir, "knowledge", "archive");
}

/** The ledger: Map id -> { id, file, meta, body, text }. `archived`: with the bugs moved to knowledge/archive too. */
export function loadBugs(qaDir, { archived = false } = {}) {
  const bugs = new Map();
  for (const dir of archived ? [archiveDir(qaDir), bugsDir(qaDir)] : [bugsDir(qaDir)]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".md")).sort()) {
      const file = path.join(dir, name);
      const text = readFileSync(file, "utf8");
      const { meta, body } = parseBug(text);
      const id = meta.id ?? name.slice(0, -3);
      bugs.set(id, { id, file, meta: { ...meta, id }, body, text });
    }
  }
  return bugs;
}

/**
 * Run `fn` while no other command changes knowledge/, so what it read is still there when it writes: the agent's
 * commands and the dashboard's buttons work on the same files at the same time.
 */
export function withLedger(qaDir, fn) {
  const lock = path.join(qaDir, "knowledge", ".lock"); // a folder: only one command can make it, and git doesn't see it
  const claim = `${lock}-old`;
  const take = (dir) => {
    try {
      mkdirSync(dir);
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      return false;
    }
  };
  const isOld = (dir) => Math.abs(Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())) > 10_000;
  const remove = (dir) => rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.dirname(lock), { recursive: true });
  while (!take(lock)) {
    // Older than any command takes: left by one that was killed. Of those that wait, only the one that makes the claim removes
    // it, and looks again first: by now it can be the new lock of a command that was faster.
    if (isOld(lock) && take(claim)) {
      try {
        if (isOld(lock)) remove(lock);
      } finally {
        remove(claim);
      }
      continue;
    }
    if (isOld(claim)) remove(claim); // killed while it had the claim
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  }
  try {
    return fn();
  } finally {
    remove(lock);
  }
}

/**
 * What a decision (its id) does to a bug's front matter: it closes the bug, and without one (null) the bug gets
 * the status it had back. A fixed bug stays fixed: the decision counts when it comes back.
 */
export function applyDecision(m, decision) {
  if (decision && m.status !== "fixed") {
    if (!m.decision) m.statusBefore = m.status;
    m.status = "wontfix";
    m.decision = decision;
  } else if (!decision && m.status === "wontfix" && m.decision) {
    m.status = m.statusBefore ?? "open";
    delete m.decision;
    delete m.statusBefore;
  }
}

/**
 * The bugs to look for in a flow (null: tied to no flow), one Markdown line each, for review.md: the open ones, and
 * those a decision covers, because one the agent finds again under another title is a new bug.
 */
export function openBugLines(bugs, flow, run) {
  const note = ({ meta: m }) => {
    if (m.status === "wontfix") return " (wontfix: a decision covers it under this title)";
    const elsewhere = seenElsewhere(m, run);
    return elsewhere ? ` (this run can't close it: ${elsewhere})` : m.source === "check" ? " (found by a check)" : "";
  };
  return [...bugs.values()]
    .filter((b) => (FIXABLE.has(b.meta.status) || b.meta.status === "wontfix") && (flow == null ? !asList(b.meta.flows).length : asList(b.meta.flows).includes(flow)))
    .sort(compareBugs)
    .map((b) => `- \`${b.id}\` ${bugSeverity(b.meta) ?? "?"}: ${b.meta.title}${note(b)}`);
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

/** The --env values a run was made with (which user, which plan), without the build switches; null when none. */
function runEnv(run) {
  const all = Object.entries(run.env ?? {}).filter(([k]) => !k.startsWith("QA_REUSE_"));
  return all.length ? Object.fromEntries(all.sort(([a], [b]) => a.localeCompare(b))) : null;
}
const envText = (env) => Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).sort().join(" ");
/** Where an app runs, for comparing runs: any local address counts as the same place, whatever its port. */
function site(url) {
  try {
    return isLocalUrl(url) ? "local" : new URL(url).host;
  } catch {
    return url;
  }
}

/** How this run saw a finding, kept on its bug: what a later run has to match before it can call the bug fixed. */
function sighting(finding, results) {
  const { run, crawl } = results;
  const s = checkStep(finding, results);
  // "check" is also said of a budget or an accessibility rule. Its step passed, so passing again proves nothing.
  const failed = s || (finding.step == null && results.flows.find((f) => f.id === finding.flow)?.status !== "passed");
  const out = { source: finding.source === "check" && !failed ? "agent" : finding.source ?? null, env: runEnv(run), baseUrl: run.baseUrl ?? null };
  const got = s && failureLines(finding, s).map((l) => /^\s*Received[^:]*:\s*(.+)$/.exec(l)?.[1]).find(Boolean);
  out.received = got ? got.trim().slice(0, 120) : null;
  const at = run.kind === "crawl" && results.flows.find((f) => f.id === finding.flow)?.steps.find((x) => x.index === finding.step);
  if (at) {
    out.page = pageOf(at);
    out.linkedFrom = crawl?.pages?.find((p) => p.url === out.page)?.from ?? null;
  } else if (out.source === "check") out.page = out.linkedFrom = null; // a flow's check found it now, so a crawled page doesn't settle it
  return out;
}

/** Where in its flows a bug was seen, kept as `steps`: "<flow>: <step name>", or just the flow. In a crawl that's its `page`. */
function placeOf({ flow, step }, results) {
  const s = results.flows.find((f) => f.id === flow)?.steps.find((x) => x.index === step);
  return s ? `${flow}: ${s.name}` : flow;
}
const flowOf = (place) => place.split(": ", 1)[0];

/** Why this run says nothing about a bug: another site or --env saw it last ("last seen with …, this run had …"). Null when it can. */
export function seenElsewhere(m, run) {
  if (m.baseUrl && run.baseUrl && site(m.baseUrl) !== site(run.baseUrl)) return `last seen on ${m.baseUrl}, this run was on ${run.baseUrl}`;
  const [then, now] = [envText(m.env), envText(runEnv(run))];
  return then !== now ? `last seen with ${then || "no --env"}, this run had ${now || "none"}` : null;
}

/**
 * What this run says about an open bug it didn't find. Its own steps or page decide, not the rest of its flow.
 *   why    the run can't tell whether the bug is gone, so `fixed` isn't accepted. `tell`: say so unasked
 *   doubt  a passed check isn't enough: only an agent that looked can say it's gone
 * Neither: the check that found the bug passes now; one that no check found still takes the agent's word.
 */
function lookAgain(bug, results, judgments) {
  const said = lookHere(bug, results, judgments);
  const elsewhere = seenElsewhere(bug.meta, results.run);
  // Its check passes here, so the summary may call it fixed.
  return elsewhere ? { why: `it was ${elsewhere}`, tell: bug.meta.source === "check" && (said.tell || !(said.why || said.doubt)) } : said;
}

function lookHere({ id, meta: m }, results, judgments) {
  const { run } = results;
  const flows = asList(m.flows);
  const check = m.source === "check";
  const passed = (f) => f.status === "passed" && !f.steps.some((s) => s.status === "failed"); // 0.6.0 passed flows with failed soft steps
  const judged = (f, s) => asList(judgments?.steps).find((x) => x?.flow === f.id && x.step === s.index);
  const filed = (f, s) => asList(judgments?.findings).some((x) => [x, ...asList(x?.alsoAt)].some((at) => at?.flow === f.id && at.step === s.index));
  /** The bug's own steps or page, `at` in words. */
  const look = (f, own, at) => {
    // A check needs no eyes. What only shows on a screenshot isn't gone when nobody looked at it.
    if (!check && LOOKS.has(m.category) && own.some((s) => s.screenshot && ["not-viewed", undefined].includes(judged(f, s)?.verdict))) return { why: `not every screenshot of ${at} was looked at` };
    const bad = check ? own.filter((s) => s.status === "failed") : [];
    if (bad.length) return { [bad.every((s) => filed(f, s)) ? "doubt" : "why"]: `${at} still fails` }; // filed as another bug: that may be all that's wrong now
    return {};
  };

  const f = run.kind === "crawl" && (m.page || !flows.length || flows.includes("crawl")) && results.flows.find((x) => x.id === "crawl");
  if (f) {
    const { pages = [], skipped = [], partial } = results.crawl ?? {};
    // Every link the crawl met was followed or listed as skipped: it wasn't cut short, by a limit or an error.
    const finished = passed(f) || (f.status === "failed" && /^(crawl: |step \d+ ")/.test(f.error ?? ""));
    const whole = finished && results.crawl && !partial && !skipped.some((x) => /^(max pages|depth limit)/.test(x.reason));
    // A check speaks for what it checked: the crawl's own can pass while the flow that also had the bug still has it.
    const inFlow = check && asList(m.steps)[0];
    const doubt = inFlow ? { doubt: `${flowOf(inFlow)} didn't run` } : {};
    if (!m.page) {
      if (!m.source && flows.length) return { why: `it was filed without its page: add \`page: /<path>\` to knowledge/bugs/${id}.md, then a crawl that visits it can tell`, tell: true };
      if (!whole) return { why: "this crawl didn't see the whole site" };
      return { ...doubt, ...(!passed(f) && { doubt: "the crawl didn't pass" }), ...look(f, f.steps, "the crawl") };
    }
    const visit = (url) => url && pages.find((p) => p.url === url || p.redirectedTo === url);
    const stepOf = (url) => f.steps.find((s) => pageOf(s) === (visit(url)?.url ?? url));
    const s = stepOf(m.page); // skipped: the link redirects or isn't a page, so it works
    if (s) return { ...doubt, ...(visit(m.page)?.notFound && { doubt: `${m.page} looks like the app's "not found" page` }), ...look(f, [s], m.page) };
    const file = fileWorks(results.crawl, m.page);
    if (file != null) return file ? doubt : { doubt: `${m.page} leads to the app's "not found" page` };
    // Gone with the link to it? The page that had the link was read (also when a script on it fails), or is gone too.
    const from = visit(m.linkedFrom);
    const read = from ? !from.error && (from.status < 400 || [404, 410].includes(from.status)) : stepOf(m.linkedFrom)?.status === "skipped";
    if (!read || skipped.some((x) => x.url === m.page)) return { why: `this crawl didn't visit ${m.page}${m.linkedFrom && !read ? ` or ${m.linkedFrom}, which linked to it` : ""}` };
    return whole ? doubt : { doubt: `nothing linked to ${m.page}, but the crawl was cut short` };
  }

  const ran = (place) => results.flows.find((x) => x.id === flowOf(place) && x.status !== "skipped");
  const partial = run.flags?.only?.length || run.flags?.tag?.length;
  if (!flows.length && partial) return { why: "it belongs to no flow, and only some flows ran" };
  const known = asList(m.steps).filter((x) => flows.includes(flowOf(x)));
  const places = known.length ? known : flows.length ? flows.filter((x) => x !== "crawl") : results.flows.map((x) => x.id);
  const said = places.filter(ran).map((place) => {
    const f = ran(place);
    const name = place.slice(f.id.length + 2); // "": the whole flow
    const same = f.steps.filter((s) => s.name === name);
    const own = !name ? f.steps : same.length ? same : f.steps.filter((s) => normalizeText(s.name) === normalizeText(name)); // its number moves when a step is added
    const ended = f.status === "passed" || (f.trace?.length > 0 && f.trace.every((t) => t.step != null)); // soft failures let it go on
    if (!ended && !(name && own.length)) return { why: `${f.id} didn't get to ${name ? `step "${name}"` : "its end"}` };
    if (name && !own.length) return { doubt: `${f.id} has no step "${name}" any more` };
    if (name && own.some((s) => s.status === "skipped")) return { why: `step "${name}" of ${f.id} was skipped` };
    if (f.steps.some((s) => s.index <= own.at(-1)?.index && judged(f, s)?.matches_spec === "no")) return { why: `${f.id} didn't do what its spec says`, tell: own.every((s) => s.status === "passed") };
    return { ...(!name && !passed(f) && { doubt: `${f.id} didn't pass` }), ...look(f, own, name ? `step "${name}" of ${f.id}` : f.id) };
  });
  if (!said.length) return { why: flows.length ? `${flows.join(", ")} didn't run` : "no flow ran" };
  // Left out of this run; a flow that no longer exists isn't in a run of all flows either, and doesn't count.
  const away = flows.length && places.find((x) => !ran(x) && (partial || results.flows.some((r) => r.id === flowOf(x))));
  if (away) said.push({ doubt: `${flowOf(away)} didn't run` });
  if (check && m.page) said.push({ doubt: "the crawl didn't run" }); // its check is the crawl's
  return { why: said.find((x) => x.why)?.why, doubt: said.find((x) => x.doubt)?.doubt, tell: check && said.some((x) => x.tell || (!x.why && !x.doubt)) }; // a step passed, so the summary may call it fixed
}

/**
 * Update knowledge/bugs from a run's validated judgments. Idempotent per run: <run>/ledger.json keeps the
 * front matter each bug had before this run touched it, so re-reporting a re-judged run starts from there.
 * A bug another run has touched since is left as that run put it: re-reporting an old run never reopens,
 * closes or recounts it.
 * A bug only counts as fixed on evidence (lookAgain): one a scripted check found closes when the check passes
 * again; any other when the agent looked for it and lists it in `fixed`. The rest is returned as `unconfirmed`.
 * `decided`: ledger id -> id of an active `intended` / `ignore` decision (applyDecision).
 * Returns the ledger: { run, findings: [{ index, fingerprint, status, file } | null], fixed (`by`: check or
 * agent), unconfirmed, counts, warnings }.
 */
export function updateLedger({ qaDir, runDir, results, judgments, decided = new Map() }) {
  const run = results.run;
  const ledgerPath = path.join(runDir, "ledger.json");
  const dir = bugsDir(qaDir);
  const bugs = loadBugs(qaDir);
  const known = new Map([...loadBugs(qaDir, { archived: true }), ...bugs]); // an archived bug keeps its id too
  const warnings = [];
  const runDate = run.startedAt ?? null;
  const seenAt = { run: run.id, date: runDate, sha: run.sha ? String(run.sha).slice(0, 12) : null };

  // Undo this run's earlier update (same run reported again), unless another run has touched the bug since.
  const prior = readJson(ledgerPath);
  const again = prior?.run === run.id;
  const before = {};
  const seeded = again ? { ...prior.seeded } : {}; // id -> hash of the body this run gave a bug it created, to tell whether anyone wrote in it since
  const seedOf = (bug) => prior?.seeded?.[bug.id] ?? bodyHash(newBody(String(bug.meta.title)));
  const pristine = (bug) => bodyHash(bug.body) === seedOf(bug);
  const later = new Map(); // fingerprint -> what this run's earlier report called it, for bugs another run touched since
  const calledThen = new Map((again ? prior.findings ?? [] : []).filter(Boolean).map((x) => [x.fingerprint, x.status]));
  // Did another run that started after this one put it there? By date: run ids are in local time, and runs come
  // from other machines too. 0.6.0 kept no date for a fix: then by id.
  const afterThis = (id, date) => id !== run.id && (date && runDate ? date > runDate : RUN_ID_RE.test(id) && RUN_ID_RE.test(run.id) ? id > run.id : null);
  const seenLater = (m) => afterThis(m.lastSeen?.run, m.lastSeen?.date);
  const fixedLater = (m) => m.status === "fixed" && afterThis(m.fixedIn, m.fixedAt);
  if (again) {
    for (const [id, was] of Object.entries(prior.before ?? {})) {
      const bug = known.get(id);
      if (!bug) continue;
      before[id] = was;
      const m = bug.meta;
      // An older run judged after this one leaves only its count: it isn't the last that saw the bug.
      const counted = Number(m.seenCount) > (Number(was?.seenCount) || 0) + (!was || calledThen.has(id) ? 1 : 0);
      if (!bugs.has(id) || counted || ((m.status === "fixed" ? fixedLater(m) : seenLater(m)) ?? true)) {
        later.set(id, calledThen.get(id) ?? "recurring");
        continue;
      }
      // Triage and rulings given or taken back since that report are the team's, not this run's: they stay.
      bug.triage = pickTriage(m);
      if (was) {
        bug.meta = { ...dropTriage(was), ...bug.triage };
        applyDecision(bug.meta, m.status === "wontfix" ? m.decision : null);
      } else bug.created = true; // created by this run: rebuilt below if still found, else removed
    }
  }
  const remember = (id) => {
    if (!(id in before)) before[id] = bugs.get(id) && !bugs.get(id).created ? { ...bugs.get(id).meta } : null;
  };

  const findings = Array.isArray(judgments?.findings) ? judgments.findings : [];
  const byId = new Map(); // ledger id -> { status, evidence: Set, flows: Set, steps: Set, aliases: Set, finding }
  const quote = (x) => `"${String(x).slice(0, 80)}"`;
  const nameOf = (f, i) => `${f.id ?? `findings[${i}]`} ${quote(f.title)}`;
  const out = findings.map((f, index) => {
    if (NOT_BUGS.has(f.category)) return null;
    const id = ledgerId(f, results, known);
    let hit = byId.get(id);
    if (!hit) {
      hit = { id, evidence: new Set(), flows: new Set(), steps: new Set(), aliases: new Set(), finding: f, index };
      byId.set(id, hit);
    } else if (String(hit.finding.title).toLowerCase() !== String(f.title).toLowerCase()) {
      const how = f.source === "check" ? 'when they are two, give each its `assertion`: the message of its own failed check' : "when they are two, make the titles differ by more than a number";
      warnings.push(`${nameOf(hit.finding, hit.index)} and ${nameOf(f, index)} count as one bug in the ledger (${id}): ${how}`);
    }
    for (const e of f.evidence ?? []) hit.evidence.add(e);
    for (const x of [f, ...asList(f.alsoAt)].filter((x) => x?.flow)) {
      hit.flows.add(x.flow);
      if (x.flow !== "crawl") hit.steps.add(placeOf(x, results));
    }
    if (fingerprint(f, results) !== id) hit.aliases.add(fingerprint(f, results));
    return { index, fingerprint: id };
  });

  // A bug `knowledge --check --apply` archived comes back (as regressed) when it's found again.
  for (const id of byId.keys()) {
    const old = known.get(id);
    if (old && !bugs.has(id) && !later.has(id)) bugs.set(id, { ...old, file: path.join(dir, `${id}.md`), text: null, archived: old.file });
  }

  const setAll = (m, fields) => {
    for (const [k, v] of Object.entries(fields)) v == null ? delete m[k] : (m[k] = v);
  };

  for (const hit of byId.values()) {
    const f = hit.finding;
    remember(hit.id);
    let bug = bugs.get(hit.id);
    if (later.has(hit.id)) {
      hit.status = later.get(hit.id);
      continue;
    }
    if (bug?.created) bug = { ...bug, meta: null };
    const evidence = [...hit.evidence].map((e) => path.relative(qaDir, path.resolve(runDir, e)).split(path.sep).join("/"));
    if (!bug?.meta) {
      hit.status = "new";
      const meta = {
        id: hit.id,
        title: String(f.title),
        status: f.category === "flaky" ? "flaky" : "open",
        severity: f.severity,
        category: f.category,
        flows: [...hit.flows].sort(),
        ...(hit.steps.size ? { steps: [...hit.steps].sort() } : {}),
        firstSeen: seenAt,
        lastSeen: seenAt,
        seenCount: 1,
        fixedIn: null,
        ...(bugs.get(hit.id)?.triage ?? {}),
      };
      setAll(meta, sighting(f, results));
      applyDecision(meta, decided.get(hit.id));
      const existing = bugs.get(hit.id); // from this run's earlier report: someone may have written in it
      const kept = existing && !pristine(existing);
      const body = kept ? existing.body : newBody(String(f.title), f);
      seeded[hit.id] = kept ? seedOf(existing) : bodyHash(body);
      bugs.set(hit.id, { id: hit.id, file: path.join(dir, `${hit.id}.md`), meta, body: refreshEvidence(body, evidence), text: existing?.text ?? null, created: false, touched: true });
      continue;
    }
    const m = bug.meta;
    applyDecision(m, null); // what it is without one; whether one covers this finding comes last
    const back = m.status === "fixed" && !fixedLater(m); // fixed by a later run: seen here, but it didn't come back
    hit.status = back ? "regressed" : "recurring";
    if (back) m.status = "regressed";
    m.flows = [...new Set([...(m.flows ?? []), ...hit.flows])].sort();
    if (hit.aliases.size) m.aliases = [...new Set([...asList(m.aliases), ...hit.aliases])].sort();
    m.seenCount = (Number(m.seenCount) || 0) + 1;
    if (!seenLater(m)) {
      if (f.category === "flaky" && m.status !== "fixed") m.status = "flaky";
      else if (m.status === "flaky") m.status = "open";
      m.severity = f.severity;
      m.category = f.category;
      const now = sighting(f, results);
      const differs = (a, b) => normalizeText(a) !== normalizeText(b); // another number is the same failure
      const doubt = m.received && now.received && differs(m.received, now.received) ? `but its check got ${now.received} where it got ${m.received} before` : !m.source && differs(m.title, f.title) ? "which had the same error in the same step" : null;
      if (doubt) warnings.push(`${nameOf(f, hit.index)} is filed as bug ${hit.id} ${quote(m.title)}, ${doubt}: if it's another bug, give the finding its own title and an \`assertion\` (what this check got)`);
      setAll(m, now);
      // A flow that didn't run this time may still have it.
      const unrun = asList(m.steps).filter((x) => !results.flows.some((r) => r.id === flowOf(x) && r.status !== "skipped"));
      if (unrun.length || hit.steps.size) m.steps = [...new Set([...unrun, ...hit.steps])].sort();
      m.lastSeen = seenAt;
      bug.body = refreshEvidence(bug.body, evidence);
    }
    applyDecision(m, decided.get(hit.id));
    bug.touched = true;
  }

  // Fixed: an open or regressed bug this run looked at again and didn't find. One pass proves nothing about a
  // flaky one: that takes the agent's word, whatever found it.
  const fixed = [];
  const unconfirmed = [];
  const untold = new Map(); // why -> the bugs that stay open for it, though nobody asked: one line for all of them
  const claimed = new Set(asList(judgments?.fixed).map((x) => findBug(known, String(x))?.id ?? String(x)));
  // What an earlier report of this run by 0.6.0 called fixed (no `by`) isn't asked about again.
  const settled = new Set((again ? prior.fixed ?? [] : []).filter((x) => !x.by).map((x) => x.fingerprint));
  const row = (bug) => ({ fingerprint: bug.id, title: bug.meta.title, flows: bug.meta.flows ?? [], file: `knowledge/bugs/${bug.id}.md` });
  for (const x of again ? prior.fixed ?? [] : []) if (later.has(x.fingerprint) && !byId.has(x.fingerprint)) fixed.push(x);
  for (const bug of bugs.values()) {
    if (bug.created || byId.has(bug.id) || fixed.some((x) => x.fingerprint === bug.id)) continue;
    if (!FIXABLE.has(bug.meta.status) && !(bug.meta.status === "flaky" && claimed.has(bug.id))) continue;
    const { why, doubt, tell } = later.has(bug.id) || seenLater(bug.meta) ? { why: `${bug.meta.lastSeen?.run ?? "another run"} has seen it since` } : lookAgain(bug, results, judgments);
    if (why) {
      const name = `${bug.id} ${quote(bug.meta.title)}`;
      if (claimed.has(bug.id)) warnings.push(`fixed: ${name} stays open: ${why}`);
      else if (tell) untold.set(why, [...(untold.get(why) ?? []), name]);
      continue;
    }
    const check = bug.meta.source === "check";
    const by = check && !doubt ? "check" : claimed.has(bug.id) ? "agent" : undefined;
    if (!by && !settled.has(bug.id)) {
      unconfirmed.push({ ...row(bug), ...(check ? { doubt } : {}) });
      continue;
    }
    remember(bug.id);
    bug.meta.status = "fixed";
    bug.meta.fixedIn = run.id;
    setAll(bug.meta, { fixedAt: runDate });
    bug.touched = true;
    fixed.push({ ...row(bug), by });
  }
  for (const [why, names] of untold) warnings.push(names.length > 1 ? `open bugs ${names.join(", ")} stay open: ${why.replace(/^it was/, "they were")}` : `open bug ${names[0]} stays open: ${why}`);
  for (const id of claimed) {
    const bug = bugs.get(id) ?? known.get(id);
    if (!bug || bug.created) warnings.push(`fixed: there is no bug ${id} in the ledger (\`qagaze bugs\` lists them)`);
    else if (byId.has(id)) warnings.push(`fixed: ${id} ${quote(bug.meta.title)} is also a finding of this run, so it stays open`);
    else if (bug.meta.status === "wontfix") warnings.push(`fixed: ${id} ${quote(bug.meta.title)} is wontfix, not open: left as it is`);
  }
  for (const b of unconfirmed) warnings.push(`open bug ${b.fingerprint} ${quote(b.title)}${b.flows.length ? ` (${b.flows.join(", ")})` : ""} isn't in judgments.json${b.doubt ? `, and its check doesn't settle it: ${b.doubt}` : ""}. Look again: still there, add it to \`findings\`; gone, add its id to \`fixed\``);

  mkdirSync(dir, { recursive: true });
  const removed = [];
  for (const bug of bugs.values()) {
    if (bug.created) {
      // Created by an earlier report of this run and no longer among its findings: drop it unless the agent
      // wrote in it or a person triaged it.
      if (!Object.keys(bug.triage ?? {}).length && pristine(bug)) unlinkSync(bug.file), removed.push(bug.id);
      continue;
    }
    if (!bug.touched && !(bug.id in before)) continue;
    const text = formatBug(bug.meta, bug.body);
    if (text !== bug.text) writeFileSafe(bug.file, text);
    if (bug.archived && existsSync(bug.archived)) unlinkSync(bug.archived);
  }
  for (const id of removed) delete before[id], delete seeded[id];

  const statusOf = new Map([...byId.values()].map((h) => [h.id, h.status]));
  const ledgerFindings = out.map((x) => (x ? { ...x, status: statusOf.get(x.fingerprint), file: `knowledge/bugs/${x.fingerprint}.md`, seenCount: bugs.get(x.fingerprint)?.meta.seenCount } : null));
  const counts = { new: 0, recurring: 0, regressed: 0, fixed: fixed.length };
  for (const s of statusOf.values()) counts[s]++;
  const ledger = { run: run.id, findings: ledgerFindings, fixed, unconfirmed, counts, before, seeded };
  writeFileSafe(ledgerPath, JSON.stringify(ledger, null, 2));
  return { ...ledger, warnings };
}

/** "1 new · 2 recurring · 0 regressed · 1 fixed since last run · 1 not kept (test bug or environment)" */
export function ledgerLine(l) {
  const left = l.findings.filter((x) => !x).length;
  return `${l.counts.new} new · ${l.counts.recurring} recurring · ${l.counts.regressed} regressed · ${l.counts.fixed} fixed since last run${left ? ` · ${left} not kept (test bug or environment)` : ""}`;
}

export const LEDGER_LABEL = { new: "New", recurring: "Recurring", regressed: "Regressed" };

/** The bug-ledger block of report.md (between markers, refreshed by `qagaze report`). Accepted: a decision covers it. */
export function ledgerMarkdown(ledger, findings) {
  const L = ["<!-- qagaze:ledger (refreshed by `qagaze report`; edit outside these markers) -->", `**Bug ledger:** ${ledgerLine(ledger)}`];
  const rows = ledger.findings
    .map((x, i) => x && { x, f: findings[i] })
    .filter(Boolean)
    .filter((r, i, all) => all.findIndex((o) => o.x.fingerprint === r.x.fingerprint) === i);
  if (rows.length) L.push("", ...rows.map(({ x, f }) => `- **[${f.suppressed ? "Accepted" : LEDGER_LABEL[x.status]}${!f.suppressed && x.status === "recurring" && x.seenCount > 1 ? ` ×${x.seenCount}` : ""}]**${f.priority ? ` ${f.priority.toUpperCase()}` : ""} ${f.title}${f.flow ? ` (${f.flow})` : ""} \`${x.file}\``));
  if (ledger.fixed.length) L.push("", "**Fixed since last run:**", ...ledger.fixed.map((b) => `- ${b.title}${b.flows.length ? ` (${b.flows.join(", ")})` : ""} \`${b.file}\``));
  if (ledger.unconfirmed?.length) L.push("", "**Still open, not checked again in this run:**", ...ledger.unconfirmed.map((b) => `- ${b.title}${b.flows.length ? ` (${b.flows.join(", ")})` : ""} \`${b.file}\``));
  L.push("<!-- /qagaze:ledger -->");
  return L.join("\n");
}

/** Put the ledger block into an existing report.md (replacing an earlier one); returns the new text. */
export function withLedgerBlock(md, block) {
  return withBlock(md, block, "ledger");
}

/**
 * Put a `<!-- qagaze:<name> -->` block into Markdown (replacing an earlier one), before "Full report:" or at the end.
 */
export function withBlock(md, block, name) {
  const re = new RegExp(`<!-- qagaze:${name}[\\s\\S]*?<!-- \\/qagaze:${name} -->`);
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
  const bugs = [...loadBugs(qaDir).values()].filter((b) => !args.status?.length || args.status.includes(b.meta.status)).sort(compareBugs);
  if (args.json) return console.log(JSON.stringify(bugs.map((b) => b.meta), null, 2)), 0;
  if (!bugs.length) return console.log(args.status?.length ? `no ${args.status.join("/")} bugs in qagaze/knowledge/bugs` : "no bugs in qagaze/knowledge/bugs yet (`qagaze report` records them)"), 0;
  const tone = { open: c.red, regressed: c.red, flaky: c.yellow, wontfix: c.dim, fixed: c.green };
  for (const b of bugs) {
    const m = b.meta;
    const seen = `seen ${m.seenCount ?? "?"}× · last ${m.lastSeen?.run ?? "?"}${m.status === "fixed" && m.fixedIn ? ` · fixed in ${m.fixedIn}` : ""}`;
    console.log(`${b.id}  ${(tone[m.status] ?? String)(String(m.status ?? "?").padEnd(9))} ${String(bugSeverity(m) ?? "?").padEnd(7)} ${triageMeta(m).priority ? `${m.priority.toUpperCase()} ` : ""}${plain(m.title ?? "")}${m.flows?.length ? c.dim(` (${m.flows.join(", ")})`) : ""}  ${c.dim(seen)}`);
  }
  return 0;
}
