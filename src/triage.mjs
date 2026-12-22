// `qagaze triage`: the team's call on a bug, kept in its ledger file (knowledge/bugs/<id>.md).
//   priority      p0..p3: how soon to fix it (the team's call; QAGaze only shows and sorts by it)
//   userSeverity  the severity a person set: reports show and sort by it instead of the agent's until it's
//                 cleared (--severity none); the verdict stays the agent's, and may follow either
//   triageNote    why, in their words
// Run again to change; `none` clears a field. The agent's own severity stays in `severity`.
import { writeFileSync } from "node:fs";
import { findingFromRun } from "./decisions.mjs";
import { fingerprint, formatBug, inLedger, loadBugs, PRIORITIES, triageMeta } from "./knowledge.mjs";
import { c, findQaDir, git, parseArgs, UsageError } from "./util.mjs";

export const PRIORITY_TEXT = { p0: "fix now", p1: "fix before release", p2: "fix soon", p3: "when there's time" };
const SEVERITIES = ["blocker", "major", "minor", "info"];

export const TRIAGE_HELP = `qagaze triage <bug id | <run>:<finding id>> [--priority p0|p1|p2|p3|none] [--severity <s>|none] [--note "..."]

Record the team's call on a bug in its ledger file (qagaze/knowledge/bugs/<id>.md; commit it):
  --priority   ${PRIORITIES.map((p) => `${p} ${PRIORITY_TEXT[p]}`).join(" · ")}
  --severity   blocker · major · minor · info: replaces the agent's severity for this bug in every
               report from now on; none gives it back to the agent. The verdict stays the agent's:
               \`qagaze report\` warns when it no longer fits and accepts one that follows yours
  --note       why, in the user's words ("" clears it)
  --by         who (default: git user.name)

The bug must be in the ledger (judged and reported at least once). Not a bug at all? That's
\`qagaze decide --kind false-positive\`.`;

/** The bug a target names: a 12-hex fingerprint, or <run>:<finding id> of a judged run. */
export function bugOfTarget(qaDir, target) {
  const bugs = loadBugs(qaDir);
  let id = target;
  if (!/^[0-9a-f]{12}$/.test(target)) {
    const found = findingFromRun(qaDir, target);
    if (!inLedger(found.finding)) throw new UsageError(`${target} is a ${found.finding.category} finding: those aren't app bugs, so the ledger doesn't keep them`);
    id = fingerprint(found.finding, found.results);
  }
  const bug = bugs.get(id);
  if (!bug) throw new UsageError(`no bug ${id} in knowledge/bugs yet: run \`qagaze report\` on the judged run first`);
  return bug;
}

export function cmdTriage(argv) {
  const args = parseArgs(argv, { priority: "string", severity: "string", note: "string", by: "string", help: "bool" });
  if (args.help || !args._.length) return console.log(TRIAGE_HELP), args.help ? 0 : 2;
  if (args._.length > 1) throw new UsageError(`one bug at a time (got ${args._.join(" ")})`);
  const pr = args.priority?.toLowerCase();
  const sev = args.severity?.toLowerCase();
  if (pr !== undefined && pr !== "none" && !PRIORITIES.includes(pr)) throw new UsageError(`--priority: one of ${PRIORITIES.join(", ")}, none`);
  if (sev !== undefined && sev !== "none" && !SEVERITIES.includes(sev)) throw new UsageError(`--severity: one of ${SEVERITIES.join(", ")}, none`);
  if (pr === undefined && sev === undefined && args.note === undefined) throw new UsageError("give --priority, --severity or --note");
  const qaDir = findQaDir();
  const bug = bugOfTarget(qaDir, args._[0]);
  const m = { ...bug.meta };
  const set = (k, v) => (v === "none" ? delete m[k] : v !== undefined && (m[k] = v));
  set("priority", pr);
  set("userSeverity", sev);
  if (args.note !== undefined) args.note.trim() ? (m.triageNote = args.note.trim()) : delete m.triageNote;
  m.triagedBy = args.by ?? git(["config", "user.name"], qaDir) ?? "user";
  m.triagedAt = new Date().toISOString().slice(0, 10);
  writeFileSync(bug.file, formatBug(m, bug.body));
  const parts = [m.priority && `priority ${m.priority} (${PRIORITY_TEXT[m.priority]})`, m.userSeverity && `severity ${m.userSeverity} (agent said ${m.severity})`].filter(Boolean);
  console.log(`${c.green("✓")} bug ${bug.id}: ${parts.join(" · ") || (m.triageNote ? "note" : "triage cleared")}${m.triageNote ? ` · ${m.triageNote}` : ""}`);
  console.log(c.dim("`qagaze report <run dir>` shows it in that run's report"));
  return 0;
}

/** One entry per finding of a run: { id, priority, userSeverity, triageNote, status }, null when the ledger has no such bug. */
export function triageOf(qaDir, findings, results) {
  const bugs = loadBugs(qaDir);
  return (findings ?? []).map((f) => {
    if (!f || typeof f !== "object") return null;
    const b = bugs.get(fingerprint(f, results));
    return b ? { id: b.id, ...triageMeta(b.meta), status: b.meta.status ?? null } : null;
  });
}
