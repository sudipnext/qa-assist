// Flow specs (qagaze/flows/*.md, written by people) and the Playwright flow scripts generated
// from them (qagaze/scripts/<id>.flow.mjs, written by the agent). A script's first line records the hash of
// the spec it was written from, so edits to the spec mark the script stale, and a hash of the script itself,
// so edits after the stamp mark it edited.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readText, sha12, shq, UsageError, writeFileSafe } from "./util.mjs";
import { parseFlowBudgets } from "./budgets.mjs";
import { DATA_LEVELS, modeBlocker } from "./modes.mjs";

/** Flow scripts are qagaze/scripts/<id>.flow.mjs. */
export const SCRIPT_EXT = ".flow.mjs";
// `script:` came later: a stamp without it is still good, it just can't tell that the script was edited.
const HEADER_RE = /^\/\/ qagaze flow: (\S.*?) spec:([0-9a-f]{12}|none)(?: script:([0-9a-f]{12}))?[ \t]*$/m;
/** A flow id names files (logs/<id>.log, screens/<id>/) and goes in comma-separated lists. */
export const FLOW_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;

/** Content hash of a spec or script; Windows line endings (git's autocrlf) don't change it. */
const textHash = (text) => sha12(text.replace(/\r\n/g, "\n"));
/** The hash of a script without its header line and the blank lines around it. */
const scriptHash = (text) => textHash(text.replace(HEADER_RE, "").trim());

/** Without the quotes around the whole value; `Rename it to "New name"` keeps its own. */
const unquote = (v) => v.replace(/^(["'])((?:(?!\1).)*)\1$/, "$2");

/**
 * Minimal front matter: `key: value` and `key: [a, b]` lines between --- fences (the list may wrap over
 * several lines). A key with no value followed by `- item` lines becomes a list; followed by indented
 * `sub: value` lines, an object of strings (used by `budgets:`).
 */
export function parseFrontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  const front = m[1].replace(/^([A-Za-z_][\w-]*\s*:)\s*(\[[^\]]*\])/gm, (_, key, list) => `${key} ${list.replace(/\s+#\s.*$/gm, "").replace(/\s*\n\s*/g, " ")}`);
  let parent = null; // the last top-level key with no value, which indented lines belong to
  for (const line of front.split(/\r?\n/)) {
    const item = parent && /^\s*-\s+(.*)$/.exec(line);
    if (item) {
      if (!Array.isArray(meta[parent])) meta[parent] = [];
      const v = unquote(item[1].replace(/(^|\s+)#\s.*$/, "").trim());
      if (v) meta[parent].push(v);
      continue;
    }
    const sub = /^\s+([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (sub && parent) {
      if (typeof meta[parent] !== "object") meta[parent] = {};
      meta[parent][sub[1]] = unquote(sub[2].replace(/\s+#\s.*$/, "").trim());
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].replace(/(^|\s+)#\s.*$/, "").trim(); // `key: value   # a comment`
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(",").map((s) => unquote(s.trim())).filter(Boolean);
    else v = unquote(v);
    meta[kv[1]] = v;
    parent = v === "" ? kv[1] : null;
  }
  return { meta, body: text.slice(m[0].length) };
}

export function listFlows(qaDir) {
  const flowsDir = path.join(qaDir, "flows");
  const scriptsDir = path.join(qaDir, "scripts");
  const specs = existsSync(flowsDir) ? readdirSync(flowsDir).filter((f) => f.endsWith(".md") && !f.startsWith("_")) : [];
  const scripts = existsSync(scriptsDir) ? readdirSync(scriptsDir).filter((f) => f.endsWith(SCRIPT_EXT)) : [];
  const byId = new Map();
  const blank = (id) => ({ id, title: id, tags: [], requires: [], after: [], data: null, restart: null, timeout: null, budgets: null, spec: null, specHash: null, script: null, scriptSpecHash: null });

  for (const f of specs) {
    const file = path.join(flowsDir, f);
    const text = readText(file);
    const { meta } = parseFrontMatter(text);
    const id = String(meta.id || f.replace(/\.md$/, ""));
    if (byId.has(id)) {
      (byId.get(id).sameId ??= []).push(f); // reported by idProblem, not lost
      continue;
    }
    byId.set(id, {
      id,
      title: meta.title || id,
      tags: asList(meta.tags),
      requires: asList(meta.requires),
      after: asList(meta.after),
      // Front matter `data:` (read | write | setup): what the flow does to data; null = write. See modes.mjs.
      data: meta.data ? String(meta.data) : null,
      restart: meta.restart || null,
      timeout: meta.timeout || null,
      // Front matter `budgets:` (raw; budgets.mjs parses it): overrides qa.config.json budgets for this flow.
      budgets: meta.budgets || null,
      spec: file,
      specHash: textHash(text),
      script: null,
      scriptSpecHash: null,
    });
  }
  for (const f of scripts) {
    const file = path.join(scriptsDir, f);
    const text = readText(file);
    const m = HEADER_RE.exec(text.split("\n", 3).join("\n"));
    const id = m?.[1] ?? f.slice(0, -SCRIPT_EXT.length);
    const entry = byId.get(id) ?? blank(id);
    entry.script = file;
    entry.scriptSpecHash = m?.[2] ?? null;
    entry.edited = !!m?.[3] && m[3] !== scriptHash(text);
    byId.set(id, entry);
  }
  return [...byId.values()]
    .map((f) => {
      const { specSteps: steps, problems } = traceFlow(f);
      return { ...f, specSteps: steps, drift: problems, state: flowState(f, problems) };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

function flowState(f, drift = []) {
  if (!f.script) return "missing-script";
  if (!f.spec) return "no-spec";
  if (!f.scriptSpecHash) return "unstamped";
  if (f.scriptSpecHash !== f.specHash) return "stale";
  // Stamped from this spec, but the script's steps no longer line up with it (edited after the stamp).
  if (drift.length) return "drift";
  return f.edited ? "edited" : "ok"; // edited: same steps, but not the script that was stamped
}

/**
 * The scripts Node can't parse, as flow id -> "scripts/login.flow.mjs:42: Unexpected token ';'". `node --check` takes one file,
 * so there's one per core at a time: 40 scripts take about 0.2 s. Not part of listFlows(), which the dashboard asks all the time.
 */
export async function syntaxErrors(flows) {
  const out = new Map();
  const todo = flows.filter((f) => f.script);
  const next = async () => {
    for (let f; (f = todo.pop()); ) {
      const said = await new Promise((resolve) => execFile(process.execPath, ["--check", f.script], (_, stdout, stderr) => resolve(stderr)));
      const why = /^SyntaxError: (.*)/m.exec(said);
      if (why) out.set(f.id, `scripts/${path.basename(f.script)}:${/:(\d+)$/m.exec(said)?.[1]}: ${why[1]}`);
    }
  };
  await Promise.all(Array.from({ length: os.availableParallelism() }, next));
  return out;
}

// ---------------------------------------------------------------- spec ↔ script step traceability
//
// Every numbered step under a spec's `## Steps` is exactly one `step()` in the script, titled with
// the same number ("3. Generate the deck"), in the spec's order. Helper steps the spec doesn't
// describe start with "setup:" or "0.". Checked statically, so it works without running the script.

/** The numbered steps under `## Steps` in a flow spec: [{ n, text }]. */
export function specSteps(text) {
  const { body } = parseFrontMatter(text);
  const out = [];
  let level = 0; // the heading level of `## Steps` while inside it; deeper headings only group its steps
  let indent = null; // of the first step: numbers further in are a step's own sub-list
  let fence = false;
  for (const line of body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      if (!level || h[1].length <= level) level = /^steps\b/i.test(h[2].trim()) ? h[1].length : 0;
      continue;
    }
    const m = level && /^( {0,3})(\d+)[.)]\s+(\S.*?)\s*$/.exec(line);
    if (!m) continue;
    indent ??= m[1].length;
    if (m[1].length <= Math.max(1, indent)) out.push({ n: Number(m[2]), text: m[3] });
  }
  return out;
}

/**
 * What a script step title says about the spec: { kind: "spec", n } for "3. …", { kind: "setup" }
 * for "setup: …" / "0. …", { kind: "other" } for anything else, { kind: "dynamic" } for null.
 */
export function stepNumber(title) {
  if (title == null) return { kind: "dynamic" };
  const t = String(title).trim();
  if (/^setup\s*:/i.test(t) || /^0+\.(\s|$)/.test(t)) return { kind: "setup" };
  const m = /^(\d+)\.(\s|$)/.exec(t);
  return m ? { kind: "spec", n: Number(m[1]) } : { kind: "other" };
}

/** Every `step(…)` call in a script, in source order: [{ title (null if not a plain string), line }]. */
export function scriptSteps(src) {
  const code = blankComments(src);
  // The calls are looked for in a copy without the text of strings and regexes: "step (1 of 3)" isn't one.
  const calls = blankComments(src, { literals: true });
  const out = [];
  const re = /(?<![\w$.])step\s*\(\s*/g;
  let m;
  while ((m = re.exec(calls))) {
    const line = code.slice(0, m.index).split("\n").length;
    const rest = code.slice(re.lastIndex);
    const lit = /^"((?:\\.|[^"\\\n])*)"|^'((?:\\.|[^'\\\n])*)'|^`((?:\\.|[^`\\$]|\$(?!\{))*)`/.exec(rest);
    const raw = lit ? (lit[1] ?? lit[2] ?? lit[3]) : null;
    out.push({ title: raw == null ? null : raw.replace(/\\(.)/g, "$1"), line });
  }
  return out;
}

/** Replace comments with spaces (same length and lines); with `literals` the text of strings and regexes too. */
function blankComments(src, { literals = false } = {}) {
  let out = "";
  let i = 0;
  let quote = null;
  const braces = []; // the open ones; "`" for a ${ in a template literal, where the code goes on until its }
  const literal = (s) => (literals ? s.replace(/[^\n]/g, " ") : s);
  while (i < src.length) {
    const ch = src[i];
    if (quote === "`" && src.startsWith("${", i)) {
      braces.push(quote);
      quote = null;
      out += "${";
      i += 2;
    } else if (quote) {
      const end = ch === quote || (ch === "\n" && quote !== "`");
      const text = ch === "\\" ? src.slice(i, i + 2) : ch;
      out += end ? ch : literal(text);
      if (end) quote = null;
      i += text.length;
    } else if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") (out += " "), i++;
    } else if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (ch === "/" && /(?:^|[(,=:[!&|?{};+]|=>|\breturn)$/.test(out.trimEnd().slice(-8))) {
      // A regex, not a division: a value can't end just before it.
      const re = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//.exec(src.slice(i))?.[0];
      out += re ? `/${literal(re.slice(1, -1))}/` : ch;
      i += re?.length ?? 1;
    } else {
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "{") braces.push(ch);
      else if (ch === "}" && braces.pop() === "`") quote = "`";
      out += ch;
      i++;
    }
  }
  return out;
}

/** Compare a spec's numbered steps with a script's step() calls; returns problems (empty = traceable). */
export function checkTrace(spec, script, { specFile = "the spec" } = {}) {
  const problems = [];
  if (!spec.length) return [`${specFile} has no numbered steps under \`## Steps\` (1. …, 2. …), so the script can't be checked against it`];
  const nums = spec.map((s) => s.n);
  if (nums.some((n, i) => n !== i + 1)) problems.push(`${specFile}: number its steps 1, 2, 3… (found ${nums.join(", ")})`);
  const specNums = new Set(nums);
  const seen = new Map(); // n → lines
  const order = [];
  for (const s of script) {
    const k = stepNumber(s.title);
    if (k.kind === "dynamic") problems.push(`line ${s.line}: step title isn't a plain string, so it can't be traced to the spec; write it out, e.g. step("3. …")`);
    else if (k.kind === "other") problems.push(`line ${s.line}: step "${s.title}" has no spec step number: start it with the number of the spec step it does ("N. ${s.title}"), or with "setup:" / "0." for a helper step the spec doesn't describe`);
    else if (k.kind === "spec") {
      if (!specNums.has(k.n)) problems.push(`line ${s.line}: step "${s.title}": the spec has no step ${k.n}`);
      if (!seen.has(k.n)) (seen.set(k.n, []), order.push(k.n));
      seen.get(k.n).push(s.line);
    }
  }
  for (const [n, lines] of seen) if (lines.length > 1) problems.push(`spec step ${n} is scripted ${lines.length} times (lines ${lines.join(", ")}): one step() per spec step; put its sub-checks inside it`);
  for (const s of spec) if (!seen.has(s.n)) problems.push(`spec step ${s.n} "${s.text}" has no script step: add step("${s.n}. …")`);
  const inSpec = order.filter((n) => specNums.has(n));
  const want = nums.filter((n) => seen.has(n));
  if (inSpec.join() !== want.join()) problems.push(`steps out of order: the script does ${inSpec.join(", ")}; the spec's order is ${want.join(", ")}`);
  return problems;
}

/** Spec steps and traceability problems for a listed flow (no problems when spec or script is missing). */
export function traceFlow(f) {
  if (!f.spec) return { specSteps: [], problems: [] };
  const steps = specSteps(readText(f.spec));
  if (!f.script) return { specSteps: steps, problems: [] };
  const specFile = `flows/${path.basename(f.spec)}`;
  return { specSteps: steps, problems: checkTrace(steps, scriptSteps(readText(f.script)), { specFile }) };
}

/** Write/refresh the header line that ties a script to its spec's current hash and its own. */
export function stampScript(flow) {
  if (!flow.script) throw new UsageError(`flow ${flow.id} has no script (expected scripts/${flow.id}${SCRIPT_EXT})`);
  const text = readText(flow.script);
  const header = `// qagaze flow: ${flow.id} spec:${flow.specHash ?? "none"} script:${scriptHash(text)}`;
  const next = HEADER_RE.test(text.split("\n", 3).join("\n"))
    ? text.replace(HEADER_RE, () => header)
    : `${header}\n${text}`;
  writeFileSafe(flow.script, next);
  return header;
}

/** The flows that --only and --tag name (both: the ones that match both), all without them. */
export function selectFlows(flows, { only, tag }) {
  const unknown = (only ?? []).filter((id) => !flows.some((f) => f.id === id));
  if (unknown.length) throw new UsageError(`unknown flow id(s): ${unknown.join(", ")}`);
  return flows.filter((f) => (!only?.length || only.includes(f.id)) && (!tag?.length || f.tags.some((t) => tag.includes(t))));
}

function asList(v) {
  return Array.isArray(v) ? v : v ? [String(v)] : [];
}

/** The `requires` names without a value in the env a flow's script gets: --env, else .env.qa, else the shell. */
export function missingEnv(flow, envFile, extraEnv = {}) {
  return flow.requires.filter((k) => !(extraEnv[k] ?? (envFile[k] || process.env[k])));
}

/** Why a QA run doesn't run a flow whose script isn't `ok`. */
function unbuiltReason(flow) {
  if (flow.state === "no-spec") return `not built: no flows/${flow.id}.md`;
  return flow.state === "stale" ? "spec changed, rebuild" : "not built";
}

/** Why a flow is switched off ("" without a reason), or undefined. A flow may be called `constructor`, a name every object has. */
export const switchedOff = (disabled, id) => (Object.hasOwn(disabled, id) ? disabled[id] : undefined);

/**
 * The flows a run leaves out before it starts, as id -> { kind, why }. `run`, `plan` and `doctor` all ask
 * here, so they agree. `flows` in run order; `building`: `run --only <one id>`, which runs that flow's
 * script even when it's switched off or not built; `build`: plan a build pass, which writes missing scripts.
 */
export function leftOutFlows(flows, { config, mode, envFile, extraEnv, building = false, build = false }) {
  const out = new Map();
  for (const f of flows) {
    const leave = (kind, why) => out.set(f.id, { kind, why });
    const off = switchedOff(config.disabled, f.id);
    const missing = missingEnv(f, envFile, extraEnv);
    const earlier = f.after.find((d) => out.has(d));
    if (off !== undefined && !building) leave("disabled", `disabled: ${off || "switched off"} (qagaze flows --enable ${shq(f.id)})`);
    else if (f.state !== "ok" && !(building && f.script) && !(build && f.spec)) leave("unbuilt", unbuiltReason(f));
    else if (modeBlocker(mode, f)) leave("mode", modeBlocker(mode, f));
    else if (f.restart === "before" && config.urlOverride) leave("url", "restart: before, but --url points at an app QAGaze doesn't run");
    else if (missing.length) leave("env", `no value for ${missing.join(", ")} (.env.qa, the shell or --env)`);
    else if (earlier) leave("after", `runs after ${earlier}, which won't run`);
  }
  return out;
}

/** "90s", "2m", "1.5h", "500ms" → milliseconds; anything else → null. */
export function parseDuration(d) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(d ?? "").trim());
  return m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2]] : null;
}

/** What's wrong with a flow's id (its spec's `id:`, else the file name), or null. */
export function idProblem(f) {
  if (!f.spec) return null; // a stray script file must not stop every run
  if (f.sameId) return `flows/${path.basename(f.spec)} and flows/${f.sameId.join(", flows/")} have the same id: give each flow its own`;
  return FLOW_ID_RE.test(f.id) ? null : "flow id: letters, digits, spaces, dots, dashes and underscores only, and a letter or digit first";
}

/** Check the id and the run-related front matter (after, data, restart, timeout) of every flow; one error lists all problems. */
export function checkFlows(flows) {
  const ids = new Set(flows.map((f) => f.id));
  const problems = [];
  for (const f of flows) {
    const id = idProblem(f);
    if (id) problems.push(`${f.id}: ${id}`);
    for (const d of f.after) {
      if (d === f.id) problems.push(`${f.id}: after: lists itself`);
      else if (!ids.has(d)) problems.push(`${f.id}: after: unknown flow id "${d}"`);
    }
    if (f.data && !DATA_LEVELS.includes(f.data)) problems.push(`${f.id}: data: "${f.data}" (use ${DATA_LEVELS.join(", ")})`);
    if (f.restart && f.restart !== "before") problems.push(`${f.id}: restart: "${f.restart}" (the only value is "before")`);
    if (f.timeout && parseDuration(f.timeout) === null) problems.push(`${f.id}: timeout: "${f.timeout}" (use e.g. 90s, 15m, 1h)`);
    for (const p of parseFlowBudgets(f.budgets).problems) problems.push(`${f.id}: ${p}`);
  }
  if (problems.length) throw new UsageError(`flow front matter:\n  ${problems.join("\n  ")}`);
  return flows;
}

/**
 * Run order: every flow after the flows in its `after`, ties by id. Throws on unknown ids and
 * cycles (naming the cycle).
 */
export function orderFlows(flows) {
  checkFlows(flows);
  const byId = new Map(flows.map((f) => [f.id, f]));
  const waiting = new Map(flows.map((f) => [f.id, new Set(f.after)]));
  const out = [];
  while (waiting.size) {
    const ready = [...waiting].filter(([, deps]) => deps.size === 0).map(([id]) => id).sort((a, b) => a.localeCompare(b));
    if (!ready.length) throw new UsageError(`flows form a cycle through \`after\`: ${findCycle(waiting).join(" → ")}`);
    const id = ready[0];
    out.push(byId.get(id));
    waiting.delete(id);
    for (const deps of waiting.values()) deps.delete(id);
  }
  return out;
}

function findCycle(waiting) {
  // Every remaining flow still waits on another remaining one, so walking `after` must loop.
  const path = [];
  let id = [...waiting.keys()].sort((a, b) => a.localeCompare(b))[0];
  while (!path.includes(id)) {
    path.push(id);
    id = [...waiting.get(id)].sort((a, b) => a.localeCompare(b))[0];
  }
  return [...path.slice(path.indexOf(id)), id];
}

/**
 * Why `flow` can't run, given what happened to the flows before it in this run (id → status,
 * or "not run: <reason>"); null when it can. A flow in `after` that isn't part of this run
 * (left out by --only / --tag) doesn't block it.
 */
export function afterBlocker(flow, outcomes) {
  for (const d of flow.after) {
    const s = outcomes.get(d);
    if (s === undefined || s === "passed") continue;
    if (s === "failed") return `after ${d} failed`;
    if (s === "error") return `after ${d} failed (error)`;
    return `after ${d} was ${s}`; // stopped, skipped, "not run: <reason>"
  }
  return null;
}
