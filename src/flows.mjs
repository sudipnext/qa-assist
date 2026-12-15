// Flow specs (qa-assist/flows/*.md, written by people) and the k6 scripts generated from them
// (qa-assist/scripts/<id>.k6.js, written by the agent). A script's first line records the hash of
// the spec it was written from, so edits to the spec mark the script stale.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sha12, UsageError } from "./util.mjs";

const HEADER_RE = /^\/\/ qa-assist flow: (\S+) spec:([0-9a-f]{12}|none)\s*$/m;

/** Minimal front matter: `key: value` and `key: [a, b]` lines between --- fences. */
export function parseFrontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].replace(/\s+#\s.*$/, "").trim(); // `key: value   # a comment`
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    else v = v.replace(/^["']|["']$/g, "");
    meta[kv[1]] = v;
  }
  return { meta, body: text.slice(m[0].length) };
}

export function listFlows(qaDir) {
  const flowsDir = path.join(qaDir, "flows");
  const scriptsDir = path.join(qaDir, "scripts");
  const specs = existsSync(flowsDir) ? readdirSync(flowsDir).filter((f) => f.endsWith(".md") && !f.startsWith("_")) : [];
  const scripts = existsSync(scriptsDir) ? readdirSync(scriptsDir).filter((f) => f.endsWith(".k6.js")) : [];
  const byId = new Map();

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
      restart: meta.restart || null,
      timeout: meta.timeout || null,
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
    const id = m?.[1] ?? f.replace(/\.k6\.js$/, "");
    const entry = byId.get(id) ?? { id, title: id, tags: [], requires: [], after: [], restart: null, timeout: null, spec: null, specHash: null };
    entry.script = file;
    entry.scriptSpecHash = m?.[2] ?? null;
    byId.set(id, entry);
  }
  return [...byId.values()]
    .map((f) => ({ ...f, state: flowState(f) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function flowState(f) {
  if (!f.script) return "missing-script";
  if (!f.spec) return "no-spec";
  if (!f.scriptSpecHash) return "unstamped";
  return f.scriptSpecHash === f.specHash ? "ok" : "stale";
}

/** Write/refresh the header line that ties a script to its spec's current hash. */
export function stampScript(flow) {
  if (!flow.script) throw new UsageError(`flow ${flow.id} has no script (expected scripts/${flow.id}.k6.js)`);
  const text = readFileSync(flow.script, "utf8");
  const header = `// qa-assist flow: ${flow.id} spec:${flow.specHash ?? "none"}`;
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

/** Check the run-related front matter (after, restart, timeout) of every flow; one error lists all problems. */
export function checkFlows(flows) {
  const ids = new Set(flows.map((f) => f.id));
  const problems = [];
  for (const f of flows) {
    for (const d of f.after) {
      if (d === f.id) problems.push(`${f.id}: after: lists itself`);
      else if (!ids.has(d)) problems.push(`${f.id}: after: unknown flow id "${d}"`);
    }
    if (f.restart && f.restart !== "before") problems.push(`${f.id}: restart: "${f.restart}" (the only value is "before")`);
    if (f.timeout && parseDuration(f.timeout) === null) problems.push(`${f.id}: timeout: "${f.timeout}" (use e.g. 90s, 15m, 1h)`);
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
