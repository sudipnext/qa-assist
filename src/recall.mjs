// The slice of the knowledge store an agent needs for one task, and the store's upkeep.
//   knowledge/flows/<id>.md  per-flow notes (selectors, popups, slow steps, fixes that worked); optional
//                            front matter `routes:` and `files:` tie the flow to app routes and source files
//   knowledge/lessons.md     app-wide lessons, kept short (knowledge.lessonsMaxLines)
//   knowledge/app.md         the app's routes and features
//   knowledge/archive/       fixed bugs moved out of knowledge/bugs by `knowledge --check --apply`
// `qagaze recall` prints one capped Markdown brief for a flow, a route, source files or a git diff;
// `qagaze knowledge --check` lists what to clean up. Nobody needs to read knowledge/ whole.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { listFlows } from "./flows.mjs";
import { describeMatch, loadDecisions } from "./decisions.mjs";
import { archiveDir, bugSeverity, bugsDir, compareBugs, findBug, loadBugs, triageMeta, withLedger } from "./knowledge.mjs";
import { c, CONFIG, findQaDir, git, loadConfig, newestRuns, parseArgs, readJson, runIdTime, UsageError } from "./util.mjs";

export const KNOWLEDGE_DEFAULTS = CONFIG.knowledge;
const OPEN = new Set(["open", "regressed"]);
/** The flow id every crawl runs under (`qagaze crawl`); it has no spec or script in the repo. */
const CRAWL = { id: "crawl", title: "Crawl (built in)", spec: null, script: null };

export function knowledgeDir(qaDir) {
  return path.join(qaDir, "knowledge");
}

export function knowledgeConfig(qaDir) {
  let cfg = {};
  try {
    cfg = loadConfig(qaDir).knowledge ?? {};
  } catch {}
  const out = { ...KNOWLEDGE_DEFAULTS };
  for (const k of Object.keys(KNOWLEDGE_DEFAULTS)) if (Number.isFinite(Number(cfg[k])) && Number(cfg[k]) > 0) out[k] = Math.floor(Number(cfg[k]));
  return out;
}

// ------------------------------------------------------------------ layout (init / update)

/** Create the knowledge files the template has and the repo lacks (never overwriting). Returns the created paths. */
export function ensureKnowledge(qaDir, templateDir) {
  const created = [];
  const walk = (rel) => {
    const src = path.join(templateDir, rel);
    for (const name of readdirSync(src)) {
      const r = path.join(rel, name);
      if (statSync(path.join(src, name)).isDirectory()) walk(r);
      else if (!existsSync(path.join(qaDir, r))) {
        mkdirSync(path.dirname(path.join(qaDir, r)), { recursive: true });
        writeFileSync(path.join(qaDir, r), readFileSync(path.join(src, name)));
        created.push(r.split(path.sep).join("/"));
      }
    }
  };
  walk("knowledge");
  return created;
}

// ------------------------------------------------------------------ flow notes

/** Front matter of a note: `key: value`, `key: [a, b]` and `key:` followed by `- item` lines. */
export function parseNote(text) {
  text = text.replace(/^\uFEFF/, ""); // a byte order mark would hide the front matter
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let list = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = list && /^\s*-\s+(.*)$/.exec(line);
    if (item) {
      meta[list].push(unquote(item[1]));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    list = null;
    if (!kv) continue;
    const v = kv[2].replace(/\s+#\s.*$/, "").trim();
    if (v === "") (meta[kv[1]] = []), (list = kv[1]);
    else if (/^\[.*\]$/.test(v)) meta[kv[1]] = splitList(v.slice(1, -1)).map(unquote).filter(Boolean);
    else meta[kv[1]] = unquote(v);
  }
  return { meta, body: text.slice(m[0].length) };
}

const unquote = (s) => String(s).trim().replace(/^(["'])((?:(?!\1).)*)\1$/, "$2");
const asList = (v) => (Array.isArray(v) ? v : v ? [String(v)] : []);

/** Split `a, "b, c", *.{ts,tsx}` at its commas, not at the ones inside quotes or braces. */
const splitList = (s) => s.match(/(?:"[^"]*"|'[^']*'|\{[^}]*\}|[^,])+/g) ?? [];

/** knowledge/flows/<id>.md files: Map id -> { id, file, rel, routes, files, body }. */
export function loadFlowNotes(qaDir) {
  const dir = path.join(knowledgeDir(qaDir), "flows");
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".md") && !n.startsWith("_")).sort()) {
    const file = path.join(dir, name);
    const { meta, body } = parseNote(readFileSync(file, "utf8"));
    const id = name.slice(0, -3);
    out.set(id, { id, file, rel: `knowledge/flows/${name}`, routes: asList(meta.routes), files: asList(meta.files), body });
  }
  return out;
}

/** Note text worth showing: HTML comments and surrounding blank lines dropped. */
function noteLines(body) {
  return body
    .replace(/<!--[\s\S]*?-->[ \t]*(\r?\n)?/g, "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .split("\n")
    .filter((l, i, all) => l || all.length > 1);
}

// ------------------------------------------------------------------ matching routes and files to flows

function normRoute(r) {
  let s = String(r ?? "").trim().replace(/[?#].*$/, "");
  s = s.replace(/^https?:\/\/[^/]+/i, "");
  if (!s.startsWith("/")) s = `/${s}`;
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

function globRe(pattern, { route = false } = {}) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (!route && pattern.startsWith("**/", i) && (i === 0 || pattern[i - 1] === "/")) (re += "(?:.*/)?"), (i += 2); // no folder in between is fine too
    else if (!route && ch === "{" && pattern.indexOf("}", i) > i) {
      const end = pattern.indexOf("}", i); // *.{ts,tsx}
      re += `(?:${pattern.slice(i + 1, end).split(",").map((x) => globRe(x.trim())).join("|")})`;
      i = end;
    } else if (ch === "*" && pattern[i + 1] === "*") (re += ".*"), i++;
    else if (ch === "*") re += route ? ".*" : "[^/]*";
    else if (ch === "?" && !route) re += "[^/]";
    else if (route && ch === ":" && /[A-Za-z_]/.test(pattern[i + 1] ?? "")) {
      while (/[\w]/.test(pattern[i + 1] ?? "")) i++;
      re += "[^/]+";
    } else if (route && ch === "[" && pattern.indexOf("]", i) > i) {
      i = pattern.indexOf("]", i); // Next.js style /deck/[id]
      re += "[^/]+";
    } else if (route && ch === "{" && pattern.indexOf("}", i) > i) {
      i = pattern.indexOf("}", i); // /deck/{id}
      re += "[^/]+";
    } else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return re;
}

/**
 * Does a route a flow knows (`pattern`: front matter or mentioned in its spec/script) cover `route`?
 * Equal, or one is a path prefix of the other (/settings covers /settings/profile and the reverse). `/`
 * only matches `/`. Patterns may use :param, [param], {param} and *.
 */
export function routeMatches(pattern, route) {
  const p = normRoute(pattern);
  const r = normRoute(route);
  if (p === "/" || r === "/") return p === r;
  if (/[:*[{]/.test(p)) {
    const re = globRe(p, { route: true });
    return new RegExp(`^${re}(?:/|$)`).test(r) || new RegExp(`^${re}$`).test(r);
  }
  return p === r || r.startsWith(`${p}/`) || p.startsWith(`${r}/`);
}

const GLOB_RE = /[*?]|\{[^}]*,[^}]*\}/;
/** Does a `files:` entry (a path, a directory, or a glob) cover this repo-relative file? */
export function fileMatches(pattern, file) {
  const p = String(pattern).trim().replace(/^\.\//, "");
  const f = String(file).trim().replace(/^\.\//, "");
  if (!p) return false;
  if (GLOB_RE.test(p)) return new RegExp(`^${globRe(p)}$`).test(f);
  const dir = p.replace(/\/+$/, "");
  return f === dir || f.startsWith(`${dir}/`);
}

/** Routes written in a spec or script: `/settings`, "/deck/123", `env.url("/login")`, /\/dashboard/. */
export function mentionedRoutes(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/(?<![\w.:/~-])\/(?:[A-Za-z0-9_\-][\w\-./:{}[\]]*)?/g)) {
    const r = m[0].replace(/[.:]+$/, "");
    if (r === "/" && !/^\/(?=[\s"'`)]|$)/.test(String(text).slice(m.index))) continue; // a lone "/" in prose
    if (/\.(?:js|mjs|ts|md|json|jpg|png|pdf|css)$/i.test(r)) continue; // a file, not a route
    out.add(normRoute(r));
  }
  return out;
}

/** A repo file named in a spec or script, with or without its extension. */
function mentionsFile(text, file) {
  const f = file.replace(/^\.\//, "");
  if (text.includes(f)) return true;
  const noExt = f.replace(/\.[A-Za-z0-9]+$/, "");
  return noExt !== f && noExt.includes("/") && text.includes(noExt);
}

/**
 * Which flows a query covers. query: { flows: [ids] } | { routes: [paths] } | { files: [repo paths] }.
 * Front matter of knowledge/flows/<id>.md first, then routes / paths mentioned in the flow spec and script, then
 * the pages the flow's latest run was on.
 * Returns [{ id, title, by: [reasons] }] in flow order.
 */
export function matchFlows(qaDir, query, { flows = listFlows(qaDir), notes = loadFlowNotes(qaDir) } = {}) {
  const hits = new Map();
  const hit = (f, why) => {
    if (!hits.has(f.id)) hits.set(f.id, { id: f.id, title: f.title, by: [] });
    const h = hits.get(f.id);
    if (!h.by.includes(why)) h.by.push(why);
  };
  const texts = new Map();
  const textOf = (f) => {
    if (!texts.has(f.id)) {
      const read = (p) => (p && existsSync(p) ? readFileSync(p, "utf8") : "");
      texts.set(f.id, { spec: read(f.spec), script: read(f.script) });
    }
    return texts.get(f.id);
  };
  let visits = null; // read only when a route needs it
  for (const id of query.flows ?? []) {
    const f = flows.find((x) => x.id === id);
    if (f) hit(f, "named");
  }
  for (const route of query.routes ?? []) {
    for (const f of flows) {
      const n = notes.get(f.id);
      const r = n?.routes.find((p) => routeMatches(p, route));
      if (r) {
        hit(f, `routes: ${r}`);
        continue;
      }
      const t = textOf(f);
      const m = [["spec", t.spec], ["script", t.script]].map(([where, text]) => [where, [...mentionedRoutes(text)].find((p) => routeMatches(p, route))]).find(([, p]) => p);
      if (m) {
        hit(f, `${m[0]} mentions ${m[1]}`);
        continue;
      }
      visits ??= latestVisits(qaDir, flows.map((x) => x.id));
      const v = visits.get(f.id);
      if (v?.routes.some((p) => routeMatches(p, route))) hit(f, `visited in ${v.run}`);
    }
  }
  for (const file of query.files ?? []) {
    for (const f of flows) {
      const n = notes.get(f.id);
      const p = n?.files.find((x) => fileMatches(x, file));
      if (p) {
        hit(f, `files: ${p}`);
        continue;
      }
      const t = textOf(f);
      if (mentionsFile(t.spec, file)) hit(f, `spec mentions ${file}`);
      else if (mentionsFile(t.script, file)) hit(f, `script mentions ${file}`);
    }
  }
  // Most certain first (named, then front matter, then spec, then script mentions, then pages seen): they get the room under the cap.
  const certainty = (h) => Math.min(...h.by.map((b) => (b === "named" ? 0 : /^(routes|files):/.test(b) ? 1 : b.startsWith("spec") ? 2 : b.startsWith("script") ? 3 : 4)));
  const order = new Map(flows.map((f, i) => [f.id, i]));
  return [...hits.values()].sort((a, b) => certainty(a) - certainty(b) || order.get(a.id) - order.get(b.id));
}

// ------------------------------------------------------------------ run history

/** The runs that have a results.json, newest first: [{ id, at }]. */
const finishedRuns = (qaDir) => newestRuns(path.join(qaDir, "reports", "runs"));

/** The last `n` results of each flow: Map id -> [{ run, date, gate, status, failed: [step names], build }]. */
export function recentResults(qaDir, ids, n = 3) {
  const want = new Set(ids);
  const out = new Map(ids.map((id) => [id, []]));
  for (const { id: run } of finishedRuns(qaDir)) {
    if (![...want].length) break;
    const r = readJson(path.join(qaDir, "reports", "runs", run, "results.json"));
    for (const f of r?.flows ?? []) {
      if (!want.has(f.id)) continue;
      out.get(f.id).push({
        run,
        date: r.run?.startedAt ?? null,
        gate: r.gate?.status ?? null,
        status: f.status ?? null,
        failed: (f.steps ?? []).filter((s) => s.status === "failed").map((s) => String(s.name ?? s.index)),
        build: r.run?.frozen === false || !!r.run?.reuse,
      });
      if (out.get(f.id).length >= n) want.delete(f.id);
    }
  }
  return out;
}

/** The pages each flow was on in its latest run with steps: Map id -> { run, routes }. Only what's still in reports/. */
function latestVisits(qaDir, ids) {
  const out = new Map();
  for (const { id: run } of finishedRuns(qaDir)) {
    if (out.size >= ids.length) break;
    for (const f of readJson(path.join(qaDir, "reports", "runs", run, "results.json"))?.flows ?? []) {
      const routes = (f.steps ?? []).filter((s) => /^https?:/.test(s.url ?? "")).map((s) => normRoute(s.url));
      if (ids.includes(f.id) && !out.has(f.id) && routes.length) out.set(f.id, { run, routes: [...new Set(routes)] });
    }
  }
  return out;
}

// ------------------------------------------------------------------ recall

/**
 * Files changed since the merge base with `base` (default: the remote's default branch, else main or master), plus
 * uncommitted and untracked ones. Paths are relative to `cwd`, the folder that holds qagaze/ (in a monorepo not the
 * repo's root), like `files:` in the notes; a file outside it keeps its path from the root.
 */
export function changedFiles(cwd, base) {
  const root = git(["rev-parse", "--show-toplevel"], cwd);
  if (!root) throw new UsageError("--changed needs a git repo");
  const remote = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root); // origin/develop
  const tries = base ? (base === "main" ? ["main", "origin/main"] : [base]) : [...new Set([...(remote ? [remote.replace(/^origin\//, ""), remote] : []), "main", "origin/main", "master", "origin/master"])];
  const used = tries.find((b) => git(["merge-base", b, "HEAD"], root));
  if (!used) throw new UsageError(`--changed: no merge base with ${tries.join(" or ")} (pass --base <branch>)`);
  const mb = git(["merge-base", used, "HEAD"], root);
  const list = (...args) => {
    const out = git(["-c", "core.quotePath=false", ...args], root);
    if (out === null) throw new UsageError(`--changed: \`git ${args.join(" ")}\` failed in ${root}`); // not "nothing changed"
    return out.split("\n").map((x) => x.trim()).filter(Boolean);
  };
  const prefix = git(["rev-parse", "--show-prefix"], cwd) ?? "";
  const files = new Set([...list("diff", "--name-only", mb), ...list("ls-files", "--others", "--exclude-standard")].map((f) => (f.startsWith(prefix) ? f.slice(prefix.length) : f)));
  return { root, base: used, files: [...files].sort() };
}

/** Everything a brief holds, uncapped: { query, flows, bugs, otherBugs, decisions, notes, results, lessons, known }. */
export function gatherRecall(qaDir, query, { flowsList = listFlows(qaDir), notes = loadFlowNotes(qaDir), lessonsLines = KNOWLEDGE_DEFAULTS.recallLessons } = {}) {
  const flows = matchFlows(qaDir, query, { flows: flowsList, notes });
  const ids = new Set(flows.map((f) => f.id));
  const bugMap = loadBugs(qaDir);
  // A crawl's bugs belong to no flow of the repo: they count for the route asked about and the ones these flows know.
  const read = (p) => (p && existsSync(p) ? readFileSync(p, "utf8") : "");
  const routes = [...(query.routes ?? []), ...flowsList.filter((f) => ids.has(f.id)).flatMap((f) => [...(notes.get(f.id)?.routes ?? []), ...mentionedRoutes(read(f.spec)), ...mentionedRoutes(read(f.script))])];
  const concerns = (b) => (b.meta.flows ?? []).some((id) => ids.has(id)) || (b.meta.page && routes.some((r) => routeMatches(r, b.meta.page)));
  const open = [...bugMap.values()].filter((b) => OPEN.has(b.meta.status)).sort(compareBugs);
  const brief = (b) => ({ id: b.id, title: b.meta.title, status: b.meta.status, severity: bugSeverity(b.meta), priority: triageMeta(b.meta).priority, flows: b.meta.flows ?? [], lastSeen: b.meta.lastSeen ?? null, file: `knowledge/bugs/${b.id}.md` });
  const bugs = open.filter(concerns).map(brief);
  const otherBugs = open.filter((b) => !b.meta.flows?.length && !concerns(b)).map(brief); // seen everywhere, or nowhere in particular
  const decisions = loadDecisions(qaDir)
    .filter((d) => d.active && decisionApplies(d, ids, bugMap, concerns))
    .map((d) => ({ id: d.id, kind: d.meta.kind, expires: d.meta.expires ?? null, reason: d.meta.reason ?? "", match: d.meta.match, file: d.rel }));
  const results = recentResults(qaDir, [...ids]);
  const lessonsFile = path.join(knowledgeDir(qaDir), "lessons.md");
  const lessonsAll = existsSync(lessonsFile) ? noteLines(readFileSync(lessonsFile, "utf8")) : [];
  return {
    query,
    flows,
    bugs,
    otherBugs,
    decisions,
    notes: Object.fromEntries(flows.map((f) => [f.id, notes.has(f.id) ? { file: notes.get(f.id).rel, lines: noteLines(notes.get(f.id).body) } : null])),
    results: Object.fromEntries([...results]),
    lessons: { file: "knowledge/lessons.md", lines: lessonsAll.slice(0, lessonsLines), total: lessonsAll.length },
    known: flowsList.map((f) => f.id),
  };
}

/** Does an active decision bear on these flows? Its flows list, else the flows of the bug it names; title/url rules with no flows apply everywhere. */
function decisionApplies(d, ids, bugs, concerns) {
  const m = d.meta.match ?? {};
  if (m.flows?.length) return m.flows.some((id) => ids.has(id));
  if (m.fingerprint) {
    const b = findBug(bugs, String(m.fingerprint));
    return !!b && concerns(b);
  }
  return ids.size > 0;
}

/** "2026-12-24 15:26" in local time, like the run ids. */
const day = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString("sv-SE").slice(0, 16) : "?");
const describeQuery = (q) =>
  [q.flows?.length && `flow ${q.flows.join(", ")}`, q.routes?.length && `route ${q.routes.join(", ")}`, q.files?.length && (q.changed ? `${q.files.length} changed file(s) vs ${q.changed}` : `files ${q.files.slice(0, 5).join(", ")}${q.files.length > 5 ? ` (+${q.files.length - 5})` : ""}`)]
    .filter(Boolean)
    .join(" · ") || "nothing";

/** The brief as Markdown lines, never more than `cap`. */
export function renderRecall(data, { cap = KNOWLEDGE_DEFAULTS.recallLines } = {}) {
  cap = Math.max(10, cap);
  const L = [`# QA recall: ${describeQuery(data.query)}`, ""];
  if (!data.flows.length) {
    L.push(`No flow matches. Flows: ${data.known.join(", ") || "(none yet)"}.`, "");
    if (data.query.files?.length) L.push("Tie flows to source files with `files:` in knowledge/flows/<id>.md front matter.", "");
  } else {
    L.push(`**Flows:** ${data.flows.map((f) => `${f.id}${f.by.includes("named") ? "" : ` (${f.by.slice(0, 2).join("; ")})`}`).join(" · ")}`, "");
  }
  // Only headings: nothing was learned yet.
  const lessonsCap = data.lessons.lines.every((l) => /^(#{1,6}\s|$)/.test(l)) ? 0 : Math.min(data.lessons.lines.length, Math.max(3, Math.floor(cap * 0.2)));
  const bugsCap = Math.max(3, Math.floor(cap * 0.15));
  const decCap = Math.max(2, Math.floor(cap * 0.08));

  const bugLines = (bugs, max) => {
    for (const b of bugs.slice(0, max)) L.push(`- **${b.status}** ${b.priority ? `${b.priority.toUpperCase()} ` : ""}${b.severity ?? "?"}: ${b.title}${b.flows.length ? ` (${b.flows.join(", ")})` : ""} · last seen ${b.lastSeen?.run ?? "?"} ${day(b.lastSeen?.date).slice(0, 10)} · \`${b.id}\``);
    if (bugs.length > max) L.push(`- … ${bugs.length - max} more: \`qagaze bugs --status open,regressed\``);
    L.push("");
  };
  if (data.flows.length || data.bugs.length) {
    L.push(`## Open bugs (${data.bugs.length})`);
    if (!data.bugs.length) L.push("None open or regressed for these flows.");
    bugLines(data.bugs, bugsCap);
  }
  if (data.otherBugs.length) {
    L.push(`## Other open bugs, tied to no flow (${data.otherBugs.length})`);
    bugLines(data.otherBugs, Math.max(2, Math.floor(cap * 0.04)));
  }
  if (data.flows.length || data.bugs.length) {
    if (data.decisions.length) {
      L.push(`## Decisions that apply (${data.decisions.length})`);
      for (const d of data.decisions.slice(0, decCap)) L.push(`- \`${d.id}\` ${d.kind}${d.expires ? ` until ${d.expires}` : ""}: ${d.reason} (${describeMatch(d.match)})`);
      if (data.decisions.length > decCap) L.push(`- … ${data.decisions.length - decCap} more: \`qagaze decisions\``);
      L.push("");
    }
  }

  // Lessons are reserved at the end; the flows share what's left.
  const tail = lessonsCap ? lessonsCap + 2 + (data.lessons.total > lessonsCap ? 1 : 0) : 0;
  const flowBudget = cap - L.length - tail - 1;
  const per = data.flows.length ? Math.floor(flowBudget / data.flows.length) : 0;
  const flowBlocks = [];
  for (const f of data.flows) {
    const B = [`## Flow ${f.id}: ${f.title}`];
    const runs = data.results[f.id] ?? [];
    if (runs.length) for (const r of runs) B.push(`- ${day(r.date)} \`${r.run}\`: ${r.status}${r.build ? " (build run)" : ""}${r.failed.length ? ` · failed: ${r.failed.join("; ")}` : ""}`);
    else B.push("- no runs recorded here yet");
    const note = data.notes[f.id];
    const room = per - B.length - 2;
    if (!note || !note.lines.length) B.push(`Notes: none yet (knowledge/flows/${f.id}.md)`);
    else if (room >= 3) {
      B.push(`Notes (\`${note.file}\`):`);
      const cut = note.lines.length > room - 1;
      B.push(...note.lines.slice(0, cut ? room - 2 : note.lines.length));
      if (cut) B.push(`… ${note.lines.length - (room - 2)} more lines: \`qagaze recall ${f.id}\` or read \`${note.file}\``);
    } else B.push(`Notes: ${note.lines.length} lines in \`${note.file}\` (\`qagaze recall ${f.id}\`)`);
    B.push("");
    flowBlocks.push(B);
  }
  // Flows that don't fit at all are named, so the agent can recall them one by one.
  let used = L.length;
  const left = [];
  for (const [i, B] of flowBlocks.entries()) {
    if (used + B.length <= cap - tail - 1) {
      L.push(...B);
      used += B.length;
    } else left.push(data.flows[i].id);
  }
  if (left.length) L.push(`Not shown (no room): ${left.join(", ")}. Recall them one at a time: \`qagaze recall <id>\`.`, "");

  if (lessonsCap) {
    L.push(`## Lessons (\`${data.lessons.file}\`${data.lessons.total > lessonsCap ? `, first ${lessonsCap} of ${data.lessons.total} lines` : ""})`);
    L.push(...data.lessons.lines.slice(0, lessonsCap));
    if (data.lessons.total > lessonsCap) L.push(`… read the rest of \`${data.lessons.file}\` only if you need it`);
  }
  while (L.length && L[L.length - 1] === "") L.pop();
  if (L.length > cap) return [...L.slice(0, cap - 1), `… cut at ${cap} lines (knowledge.recallLines)`];
  return L;
}

export const RECALL_HELP = `qagaze recall <flow-id…> [--json] [--lines N]
qagaze recall --route <path> | --files <path…> | --changed [--base <branch>]

Print one short Markdown brief (at most knowledge.recallLines lines, default ${KNOWLEDGE_DEFAULTS.recallLines}) with what the
knowledge store knows about the matched flows: open and regressed bugs (most urgent first, with the
team's priority and severity), decisions that apply, the flow notes (knowledge/flows/<id>.md), the last
3 results of each flow, and the first lines of knowledge/lessons.md. Read this instead of the
knowledge/ folder. The id \`crawl\` stands for \`qagaze crawl\`; its bugs also show for the route they're on.
  --route    flows that cover an app route (/settings/profile)
  --files    flows tied to these repo files (comma-separated or listed after --files)
  --changed  flows tied to the files changed since the merge base with --base (default: the remote's
             default branch, else main or master), uncommitted and untracked ones included; files under
             qagaze/ don't count
Flows are matched by knowledge/flows/<id>.md front matter (routes:, files:) first, then by the routes and
paths their spec and script mention, then by the pages their latest run was on.`;

export function cmdRecall(argv) {
  const args = parseArgs(argv, { route: "list", files: "list", changed: "bool", base: "string", json: "bool", lines: "string", help: "bool" }, { max: Infinity });
  if (args.help) return console.log(RECALL_HELP), 0;
  const qaDir = findQaDir();
  const k = knowledgeConfig(qaDir);
  const cap = args.lines != null ? Number(args.lines) : k.recallLines;
  if (!Number.isInteger(cap) || cap < 10) throw new UsageError("--lines: a whole number, 10 or more");
  if (args.base && !args.changed) throw new UsageError("--base goes with --changed");
  const modes = [args._.length && !args.files ? "flow" : null, args.route && "route", args.files && "files", args.changed && "changed"].filter(Boolean);
  if (modes.length !== 1) throw new UsageError("recall one of: <flow-id…>, --route <path>, --files <path…>, --changed (qagaze recall --help)");
  const flowsList = listFlows(qaDir);
  if (args._.includes(CRAWL.id) && !flowsList.some((f) => f.id === CRAWL.id)) flowsList.push(CRAWL);
  const query = {};
  if (modes[0] === "flow") {
    const unknown = args._.filter((id) => !flowsList.some((f) => f.id === id));
    if (unknown.length) throw new UsageError(`unknown flow ${unknown.join(", ")} (flows: ${flowsList.map((f) => f.id).join(", ") || "none yet"})`);
    query.flows = args._;
  } else if (modes[0] === "route") query.routes = args.route.map(normRoute);
  else if (modes[0] === "files") query.files = [...args.files, ...args._].map((p) => repoRel(qaDir, p));
  else {
    const ch = changedFiles(path.dirname(qaDir), args.base);
    query.files = ch.files.filter((f) => !f.startsWith(`${path.basename(qaDir)}/`)); // the QA files themselves aren't the app's
    query.changed = ch.base;
  }
  const data = gatherRecall(qaDir, query, { flowsList, lessonsLines: k.recallLessons });
  if (args.json) return console.log(JSON.stringify(data, null, 2)), 0;
  console.log(renderRecall(data, { cap }).join("\n"));
  return 0;
}

/** A path given on the command line, made relative to the repo root (qagaze/..). */
function repoRel(qaDir, p) {
  const root = path.dirname(qaDir);
  const abs = path.resolve(process.cwd(), p);
  const rel = path.relative(root, abs);
  return (rel.startsWith("..") ? String(p) : rel).split(path.sep).join("/");
}

// ------------------------------------------------------------------ knowledge --check

const FILE_EXT = /\.(?:m?[jt]sx?|cjs|json|md|py|rb|go|rs|java|kt|php|cs|swift|vue|svelte|astro|html?|css|scss|less|ya?ml|toml|ini|sql|sh|txt|csv|pdf|png|jpe?g|svg|gif|webp|xlsx?|docx?|pptx?|env)$/i;

/** Backticked tokens in Markdown that look like repo paths (not routes, selectors, globs or commands). */
export function referencedPaths(text) {
  const out = new Set();
  for (const m of String(text).replace(/```[\s\S]*?```/g, "").matchAll(/`([^`\n]+)`/g)) {
    const t = m[1].trim();
    if (!t || /[\s<>*?=#[\](){}'"$|,;]/.test(t)) continue;
    if (/^(?:\/|https?:|~|-)/.test(t) || /^[a-z]+:/i.test(t)) continue;
    if (!t.includes("/") && !FILE_EXT.test(t)) continue;
    if (t.includes("/") && !/^[\w@.\-/]+$/.test(t)) continue;
    out.add(t.replace(/^\.\//, ""));
  }
  return [...out];
}

/** Where a referenced path would live: the repo root, else qagaze/ (notes often say `flows/x.md`). */
function pathExists(qaDir, p) {
  if (/^(?:reports|\.env)/.test(p) || /(?:^|\/)reports\//.test(p)) return true; // run output and secrets aren't committed
  return existsSync(path.join(path.dirname(qaDir), p)) || existsSync(path.join(qaDir, p)) || existsSync(path.join(knowledgeDir(qaDir), p));
}

/** The to-do list: [{ kind, file, message }]. kinds: archive, expired-decision, invalid-decision, missing-file, lessons-long, orphan-notes, orphan-bug, no-routes. */
export function checkKnowledge(qaDir) {
  const k = knowledgeConfig(qaDir);
  const todo = [];
  const runs = finishedRuns(qaDir);

  for (const b of loadBugs(qaDir).values()) {
    if (b.meta.status !== "fixed" || !b.meta.fixedIn) continue;
    // Its run may be gone or on another machine; 0.6.0 kept no date.
    const fixedAt = runs.find((r) => r.id === b.meta.fixedIn)?.at ?? (Date.parse(b.meta.fixedAt ?? "") || runIdTime(String(b.meta.fixedIn)));
    const since = runs.filter((r) => r.id !== b.meta.fixedIn && r.at > fixedAt).length;
    if (since > k.archiveAfterRuns)
      todo.push({ kind: "archive", id: b.id, file: `knowledge/bugs/${b.id}.md`, runsSince: since, message: `bug ${b.id} "${b.meta.title}" fixed in ${b.meta.fixedIn}, ${since} runs ago: \`--apply\` moves it to knowledge/archive/` });
  }
  for (const d of loadDecisions(qaDir)) {
    if (d.error) todo.push({ kind: "invalid-decision", id: d.id, file: d.rel, message: `decision ${d.id} can't be used: ${d.error}: fix or delete it` });
    else if (d.expired) todo.push({ kind: "expired-decision", id: d.id, file: d.rel, message: `decision ${d.id} (${d.meta.kind}) expired ${d.meta.expires}: ask the user whether to renew it (\`qagaze decide … --expires\`) or delete the file` });
  }

  const notes = loadFlowNotes(qaDir);
  const kdir = knowledgeDir(qaDir);
  const scanned = [...[...notes.values()].map((n) => ({ rel: n.rel, text: n.body, files: n.files })), ...["lessons.md", "app.md"].filter((n) => existsSync(path.join(kdir, n))).map((n) => ({ rel: `knowledge/${n}`, text: readFileSync(path.join(kdir, n), "utf8"), files: [] }))];
  for (const s of scanned) {
    const refs = [...new Set([...referencedPaths(s.text), ...s.files.filter((f) => !GLOB_RE.test(f)).map((f) => f.replace(/^\.\//, "").replace(/\/+$/, ""))])];
    const gone = refs.filter((p) => !pathExists(qaDir, p));
    if (gone.length) todo.push({ kind: "missing-file", file: s.rel, paths: gone, message: `${s.rel} names files that are no longer in the repo: ${gone.map((p) => `\`${p}\``).join(", ")}: update or drop those notes` });
  }

  const lessons = path.join(kdir, "lessons.md");
  if (existsSync(lessons)) {
    const n = readFileSync(lessons, "utf8").replace(/\n+$/, "").split("\n").length;
    if (n > k.lessonsMaxLines) todo.push({ kind: "lessons-long", file: "knowledge/lessons.md", lines: n, max: k.lessonsMaxLines, message: `knowledge/lessons.md has ${n} lines (max ${k.lessonsMaxLines}): move flow-specific lessons to knowledge/flows/<id>.md, merge duplicates, drop stale ones` });
  }
  const flows = listFlows(qaDir);
  const noRoutes = flows.filter((f) => f.state === "ok" && !notes.get(f.id)?.routes.length).map((f) => f.id);
  if (noRoutes.length) todo.push({ kind: "no-routes", ids: noRoutes, file: "knowledge/flows", message: `built flows without \`routes:\` in knowledge/flows/<id>.md: ${noRoutes.join(", ")}: add the app routes they cover, so \`qagaze recall --route\` finds them` });
  const ids = new Set([CRAWL.id, ...flows.map((f) => f.id)]);
  for (const n of notes.values()) if (!ids.has(n.id)) todo.push({ kind: "orphan-notes", id: n.id, file: n.rel, message: `${n.rel}: flow ${n.id} no longer exists: fold what still holds into another flow's notes, then delete it` });
  // Only a run of one of its flows can call a bug fixed, and `recall` finds it by them.
  for (const b of loadBugs(qaDir).values()) {
    const own = asList(b.meta.flows);
    if (!OPEN.has(b.meta.status) || !own.length || own.some((id) => ids.has(id))) continue;
    const gone = own.join(", ");
    todo.push({ kind: "orphan-bug", id: b.id, file: `knowledge/bugs/${b.id}.md`, flows: own, message: `${b.meta.status} bug ${b.id} "${b.meta.title}" belongs to ${gone}, which no longer exist${own.length > 1 ? "" : "s"}, so no run can close it: put the flow that covers it now in the \`flows:\` line of knowledge/bugs/${b.id}.md (\`flows: [<id>]\`), or record a decision (\`qagaze decide ${b.id}\`)` });
  }
  return todo;
}

/** Move bugs fixed long ago to knowledge/archive/. Returns the moved fingerprints. */
export function archiveBugs(qaDir, items) {
  const dir = archiveDir(qaDir);
  const moved = [];
  for (const t of items.filter((x) => x.kind === "archive")) {
    const from = path.join(bugsDir(qaDir), `${t.id}.md`);
    if (!existsSync(from)) continue;
    mkdirSync(dir, { recursive: true });
    renameSync(from, path.join(dir, `${t.id}.md`));
    moved.push(t.id);
  }
  return moved;
}

export const KNOWLEDGE_HELP = `qagaze knowledge [--check [--apply]] [--json]

Without --check: what the knowledge store (qagaze/knowledge/) holds, in one line per part.
--check   a to-do list for the agent (exit 0 always):
            bugs fixed more than knowledge.archiveAfterRuns (default ${KNOWLEDGE_DEFAULTS.archiveAfterRuns}) runs ago
            expired (or unreadable) decisions
            notes that name files (\`backticked/paths\`, files:) no longer in the repo
            knowledge/lessons.md over knowledge.lessonsMaxLines (default ${KNOWLEDGE_DEFAULTS.lessonsMaxLines}) lines
            flow notes and open bugs of flows that no longer exist (renamed, merged, removed)
            built flows whose notes name no \`routes:\`
--apply   move those old fixed bugs to knowledge/archive/ (the only thing it changes; the rest is yours)`;

export function cmdKnowledge(argv) {
  const args = parseArgs(argv, { check: "bool", apply: "bool", json: "bool", help: "bool" });
  if (args.help) return console.log(KNOWLEDGE_HELP), 0;
  if (args.apply && !args.check) throw new UsageError("--apply goes with --check");
  const qaDir = findQaDir();
  if (!args.check) {
    const kdir = knowledgeDir(qaDir);
    const bugs = [...loadBugs(qaDir).values()];
    const count = (s) => bugs.filter((b) => b.meta.status === s).length;
    const lines = (n) => (existsSync(path.join(kdir, n)) ? readFileSync(path.join(kdir, n), "utf8").replace(/\n+$/, "").split("\n").length : 0);
    const archived = existsSync(path.join(kdir, "archive")) ? readdirSync(path.join(kdir, "archive")).filter((n) => n.endsWith(".md")).length : 0;
    const summary = {
      bugs: Object.fromEntries(["open", "regressed", "flaky", "wontfix", "fixed"].map((s) => [s, count(s)])),
      archived,
      decisions: loadDecisions(qaDir).length,
      flowNotes: loadFlowNotes(qaDir).size,
      lessonsLines: lines("lessons.md"),
      appLines: lines("app.md"),
    };
    if (args.json) return console.log(JSON.stringify(summary, null, 2)), 0;
    console.log(`bugs: ${Object.entries(summary.bugs).map(([s, n]) => `${n} ${s}`).join(" · ")} · ${archived} archived`);
    console.log(`decisions: ${summary.decisions} · flow notes: ${summary.flowNotes} · lessons.md: ${summary.lessonsLines} lines · app.md: ${summary.appLines} lines`);
    console.log(c.dim("Recall a slice with `qagaze recall <flow>`; clean up with `qagaze knowledge --check`."));
    return 0;
  }
  const check = () => {
    const todo = checkKnowledge(qaDir);
    return { todo, archived: args.apply ? archiveBugs(qaDir, todo) : [] };
  };
  const { todo, archived } = args.apply ? withLedger(qaDir, check) : check();
  const left = todo.filter((t) => !(t.kind === "archive" && archived.includes(t.id)));
  if (args.json) return console.log(JSON.stringify({ todo: left, archived }, null, 2)), 0;
  for (const id of archived) console.log(`${c.green("✓")} archived knowledge/bugs/${id}.md → knowledge/archive/${id}.md`);
  if (!left.length) return console.log(archived.length ? "nothing else to do" : "knowledge store is tidy: nothing to do"), 0;
  console.log(`${left.length} to do:`);
  for (const t of left) console.log(`- [${t.kind}] ${t.message}`);
  return 0;
}
