// Flow specs (qagaze/flows/*.md, written by people) and the Playwright flow scripts generated
// from them (qagaze/scripts/<id>.flow.mjs, written by the agent). A script's first line records the hash of
// the spec it was written from, so edits to the spec mark the script stale.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sha12, UsageError } from "./util.mjs";
import { parseFlowBudgets } from "./budgets.mjs";
import { DATA_LEVELS } from "./modes.mjs";

/** Flow scripts are qagaze/scripts/<id>.flow.mjs. */
export const SCRIPT_EXT = ".flow.mjs";
/** Scripts from QAGaze < 0.6 (k6 browser). Listed as `legacy-k6`, never run. */
export const K6_EXT = ".k6.js";
/** Why a QA run skips a legacy-k6 flow, and what `--only` / `stamp` say about one. */
export const LEGACY_K6_REASON = "k6 script, rebuild for Playwright";
export const legacyK6Hint = (id) =>
  `scripts/${id}${K6_EXT} is a k6 script from QAGaze < 0.6; rewrite it as scripts/${id}${SCRIPT_EXT} with lib/qa.mjs (see qagaze/AGENTS.md, "build scripts"), then \`qagaze stamp ${id}\` and delete the .k6.js file`;
// Scripts stamped before 0.6 say `// qa-assist flow:` (QAGaze's old name); both are read, stamp writes `qagaze`.
const HEADER_RE = /^\/\/ (?:qagaze|qa-assist) flow: (\S+) spec:([0-9a-f]{12}|none)\s*$/m;

/**
 * Minimal front matter: `key: value` and `key: [a, b]` lines between --- fences. A key with no value
 * followed by indented `sub: value` lines becomes an object of strings (used by `budgets:`).
 */
export function parseFrontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let parent = null; // the last top-level key with no value, which indented lines belong to
  for (const line of m[1].split(/\r?\n/)) {
    const sub = /^\s+([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (sub && parent) {
      if (typeof meta[parent] !== "object") meta[parent] = {};
      meta[parent][sub[1]] = sub[2].replace(/\s+#\s.*$/, "").trim().replace(/^["']|["']$/g, "");
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].replace(/(^|\s+)#\s.*$/, "").trim(); // `key: value   # a comment`
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    else v = v.replace(/^["']|["']$/g, "");
    meta[kv[1]] = v;
    parent = v === "" ? kv[1] : null;
  }
  return { meta, body: text.slice(m[0].length) };
}

export function listFlows(qaDir) {
  const flowsDir = path.join(qaDir, "flows");
  const scriptsDir = path.join(qaDir, "scripts");
  const specs = existsSync(flowsDir) ? readdirSync(flowsDir).filter((f) => f.endsWith(".md") && !f.startsWith("_")) : [];
  const scriptFiles = existsSync(scriptsDir) ? readdirSync(scriptsDir) : [];
  const scripts = scriptFiles.filter((f) => f.endsWith(SCRIPT_EXT));
  const k6Scripts = scriptFiles.filter((f) => f.endsWith(K6_EXT));
  const byId = new Map();
  const blank = (id) => ({ id, title: id, tags: [], requires: [], after: [], data: null, restart: null, timeout: null, budgets: null, spec: null, specHash: null, script: null, scriptSpecHash: null });

  for (const f of specs) {
    const file = path.join(flowsDir, f);
    const text = readFileSync(file, "utf8");
    const { meta } = parseFrontMatter(text);
    const id = String(meta.id || f.replace(/\.md$/, ""));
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
      specHash: sha12(text),
      script: null,
      scriptSpecHash: null,
    });
  }
  for (const f of scripts) {
    const file = path.join(scriptsDir, f);
    const head = readFileSync(file, "utf8").split("\n", 3).join("\n");
    const m = HEADER_RE.exec(head);
    const id = m?.[1] ?? f.slice(0, -SCRIPT_EXT.length);
    const entry = byId.get(id) ?? blank(id);
    entry.script = file;
    entry.scriptSpecHash = m?.[2] ?? null;
    byId.set(id, entry);
  }
  // Legacy k6 scripts: the flow is `legacy-k6` unless a .flow.mjs exists, which wins (the k6 file is ignored).
  for (const f of k6Scripts) {
    const file = path.join(scriptsDir, f);
    const id = HEADER_RE.exec(readFileSync(file, "utf8").split("\n", 3).join("\n"))?.[1] ?? f.slice(0, -K6_EXT.length);
    const entry = byId.get(id) ?? blank(id);
    if (entry.script) entry.ignoredK6 = file;
    else entry.k6Script = file;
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
  if (!f.script) return f.k6Script ? "legacy-k6" : "missing-script";
  if (!f.spec) return "no-spec";
  if (!f.scriptSpecHash) return "unstamped";
  if (f.scriptSpecHash !== f.specHash) return "stale";
  // Stamped from this spec, but the script's steps no longer line up with it (edited after the stamp).
  return drift.length ? "drift" : "ok";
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
  let inSteps = false;
  let fence = false;
  for (const line of body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      inSteps = /^steps\b/i.test(h[1].trim());
      continue;
    }
    const m = inSteps && /^ ?(\d+)[.)]\s+(\S.*?)\s*$/.exec(line);
    if (m) out.push({ n: Number(m[1]), text: m[2] });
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
  const out = [];
  const re = /(?<![\w$.])step\s*\(\s*/g;
  let m;
  while ((m = re.exec(code))) {
    const line = code.slice(0, m.index).split("\n").length;
    const rest = code.slice(re.lastIndex);
    const lit = /^"((?:\\.|[^"\\\n])*)"|^'((?:\\.|[^'\\\n])*)'|^`((?:\\.|[^`\\$]|\$(?!\{))*)`/.exec(rest);
    const raw = lit ? (lit[1] ?? lit[2] ?? lit[3]) : null;
    out.push({ title: raw == null ? null : raw.replace(/\\(.)/g, "$1"), line });
  }
  return out;
}

/** Replace comments with spaces (keeping line numbers), leaving strings alone. */
function blankComments(src) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === "\\") out += src[++i] ?? "";
      else if (ch === quote || (ch === "\n" && quote !== "`")) quote = null;
      i++;
    } else if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") (out += " "), i++;
    } else if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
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
  const steps = specSteps(readFileSync(f.spec, "utf8"));
  if (!f.script) return { specSteps: steps, problems: [] };
  const specFile = `flows/${path.basename(f.spec)}`;
  return { specSteps: steps, problems: checkTrace(steps, scriptSteps(readFileSync(f.script, "utf8")), { specFile }) };
}

/** Write/refresh the header line that ties a script to its spec's current hash. */
export function stampScript(flow) {
  if (!flow.script && flow.k6Script) throw new UsageError(`flow ${flow.id}: not stamped: ${legacyK6Hint(flow.id)}`);
  if (!flow.script) throw new UsageError(`flow ${flow.id} has no script (expected scripts/${flow.id}${SCRIPT_EXT})`);
  const text = readFileSync(flow.script, "utf8");
  const header = `// qagaze flow: ${flow.id} spec:${flow.specHash ?? "none"}`;
  const next = HEADER_RE.test(text.split("\n", 3).join("\n"))
    ? text.replace(HEADER_RE, header)
    : `${header}\n${text}`;
  writeFileSync(flow.script, next);
  return header;
}

export function selectFlows(flows, { only, tag, includeStale = true } = {}) {
  let out = flows.filter((f) => f.script);
  if (only?.length) {
    const want = new Set(only);
    const unknown = only.filter((id) => !flows.some((f) => f.id === id));
    if (unknown.length) throw new UsageError(`unknown flow id(s): ${unknown.join(", ")}`);
    out = out.filter((f) => want.has(f.id));
  }
  if (tag?.length) out = out.filter((f) => f.tags.some((t) => tag.includes(t)));
  if (!includeStale) out = out.filter((f) => f.state === "ok" || f.state === "no-spec");
  return out;
}

function asList(v) {
  return Array.isArray(v) ? v : v ? [String(v)] : [];
}

/** "90s", "2m", "1.5h", "500ms" → milliseconds; anything else → null. */
export function parseDuration(d) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(d ?? "").trim());
  return m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2]] : null;
}

/** Check the run-related front matter (after, data, restart, timeout) of every flow; one error lists all problems. */
export function checkFlows(flows) {
  const ids = new Set(flows.map((f) => f.id));
  const problems = [];
  for (const f of flows) {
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
 * or "not-run: <reason>"); null when it can. A flow in `after` that isn't part of this run
 * (left out by --only / --tag) doesn't block it.
 */
export function afterBlocker(flow, outcomes) {
  for (const d of flow.after) {
    const s = outcomes.get(d);
    if (s === undefined || s === "passed") continue;
    if (s === "stopped") return `after ${d} was stopped`;
    return `after ${d} failed` + (s === "failed" ? "" : s === "error" ? " (error)" : ` (${s})`);
  }
  return null;
}
