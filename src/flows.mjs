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
    let v = kv[2].trim();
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
      tags: Array.isArray(meta.tags) ? meta.tags : meta.tags ? [meta.tags] : [],
      requires: Array.isArray(meta.requires) ? meta.requires : meta.requires ? [meta.requires] : [],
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
    const entry = byId.get(id) ?? { id, title: id, tags: [], requires: [], spec: null, specHash: null };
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
