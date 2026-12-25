// Page budgets: limits a flow's pages should stay within, checked from the step evidence the runtime
// already records (console errors, failed requests, web vitals). qa.config.json `budgets` sets them
// for every flow; a flow's front matter `budgets:` overrides them for that flow.
//
//   qa.config.json   "budgets": { "lcpMs": { "max": 4000, "mode": "fail" }, "cls": 0.2, "consoleErrors": "off" }
//   flow front matter
//     budgets:
//       lcpMs: 4000 fail      # max and mode
//       cls: 0.25             # max (mode from the config)
//       consoleErrors: off    # not checked for this flow
//     or inline: budgets: { lcpMs: 4000 fail, cls: 0.25 }
//
// Each budget is { max, mode }: "warn" (default; a breach is listed, the gate ignores it), "fail" (a
// breach fails the gate) or "off" (not checked). A breach is an actual value above max.
import { UsageError } from "./util.mjs";

export const BUDGET_MODES = ["warn", "fail", "off"];

/**
 * The budgets, with their defaults and how a flow's actual value is worked out from its steps.
 *   total: summed over the flow's steps (counts); otherwise the largest value any step saw.
 *   step: the step where the max happened (the one with the most for counts, the first with the
 *         largest value for vitals).
 */
export const BUDGETS = [
  // `totals`: the whole counts, where the step's lists stop at 30 (results from an older runtime have only the lists).
  { name: "consoleErrors", label: "console errors", max: 0, total: true, value: (s) => s.totals?.consoleErrors ?? (s.console ?? []).filter((m) => m.type === "error").length },
  { name: "failedRequests", label: "failed requests", max: 0, total: true, value: (s) => s.totals?.failedRequests ?? (s.failedRequests ?? []).length },
  { name: "lcpMs", label: "LCP", unit: "ms", max: 2500, value: (s) => s.vitals?.lcp ?? null },
  { name: "cls", label: "CLS", max: 0.1, value: (s) => s.vitals?.cls ?? null },
];
const BY_NAME = new Map(BUDGETS.map((b) => [b.name, b]));

/** The default budgets: every one on, in warn mode. */
export function defaultBudgets() {
  return Object.fromEntries(BUDGETS.map((b) => [b.name, { max: b.max, mode: "warn" }]));
}

/**
 * qa.config.json `budgets` → { consoleErrors: { max, mode }, … } for all four. Each entry may be
 * { max, mode }, a number (max) or a mode string. Throws a UsageError on anything else.
 */
export function loadBudgets(raw, file = "qa.config.json") {
  const out = defaultBudgets();
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new UsageError(`${file}: budgets must be an object, e.g. { "lcpMs": { "max": 2500, "mode": "warn" } }`);
  const problems = [];
  for (const [name, v] of Object.entries(raw)) {
    const p = applyBudget(out, name, v);
    if (p) problems.push(`budgets.${p}`);
  }
  if (problems.length) throw new UsageError(`${file}: ${problems.join("; ")}`);
  return out;
}

/** Set out[name] from a config value; returns a problem string, or null. */
function applyBudget(out, name, v) {
  if (!BY_NAME.has(name)) return `${name}: unknown budget (known: ${BUDGETS.map((b) => b.name).join(", ")})`;
  const cur = out[name];
  if (typeof v === "number") v = { max: v };
  else if (typeof v === "string") v = { mode: v };
  if (!v || typeof v !== "object" || Array.isArray(v)) return `${name}: expected { max, mode }, a number or a mode`;
  for (const k of Object.keys(v)) if (k !== "max" && k !== "mode") return `${name}: unknown key "${k}" (use max and mode)`;
  const max = v.max === undefined ? cur.max : v.max;
  const mode = v.mode === undefined ? cur.mode : v.mode;
  if (typeof max !== "number" || !Number.isFinite(max) || max < 0) return `${name}.max must be a number >= 0 (got ${JSON.stringify(v.max)})`;
  if (!BUDGET_MODES.includes(mode)) return `${name}.mode must be ${BUDGET_MODES.join(", ")} (got ${JSON.stringify(v.mode)})`;
  out[name] = { max, mode };
  return null;
}

/**
 * A flow's front matter `budgets:` (an object of strings from an indented block, or an inline
 * "{ lcpMs: 4000 fail, cls: 0.25 }" string) → { overrides, problems }. Each value: "<max>",
 * "<max> <mode>" or "<mode>".
 */
export function parseFlowBudgets(raw) {
  const overrides = {};
  const problems = [];
  if (raw === undefined || raw === null || raw === "") return { overrides, problems };
  let entries;
  if (typeof raw === "object" && !Array.isArray(raw)) entries = Object.entries(raw);
  else {
    const m = /^\{(.*)\}$/.exec(String(raw).trim());
    if (!m) return { overrides, problems: [`budgets: expected an indented block or { name: value, … } (got ${JSON.stringify(raw)})`] };
    entries = [];
    for (const part of m[1].split(",").map((s) => s.trim()).filter(Boolean)) {
      const kv = /^([A-Za-z_]\w*)\s*:\s*(.*)$/.exec(part);
      if (!kv) problems.push(`budgets: "${part}" (expected name: value)`);
      else entries.push([kv[1], kv[2]]);
    }
  }
  for (const [name, value] of entries) {
    const words = String(value).trim().split(/\s+/).filter(Boolean);
    const v = {};
    for (const w of words) {
      if (BUDGET_MODES.includes(w) && v.mode === undefined) v.mode = w;
      else if (/^\d+(\.\d+)?$/.test(w) && v.max === undefined && v.mode === undefined) v.max = Number(w);
      else {
        v.bad = true;
        break;
      }
    }
    if (v.bad || !words.length) {
      problems.push(`budgets: ${name}: "${value}" (use a max, a mode, or both: "4000 fail")`);
      continue;
    }
    delete v.bad;
    if (!BY_NAME.has(name)) {
      problems.push(`budgets: ${name}: unknown budget (known: ${BUDGETS.map((b) => b.name).join(", ")})`);
      continue;
    }
    overrides[name] = v;
  }
  return { overrides, problems };
}

/** The budgets a flow runs with: the config's, with its front matter on top. */
export function resolveBudgets(config, flowRaw) {
  const out = { ...(config ?? defaultBudgets()) };
  const { overrides } = parseFlowBudgets(flowRaw);
  for (const [name, v] of Object.entries(overrides)) out[name] = { ...out[name], ...v };
  return out;
}

/**
 * Compare a flow's steps with its budgets: [{ name, max, actual, mode, breached, step }] for each
 * budget not off. `actual` is null when no step measured it (e.g. no LCP on a blank page).
 */
export function evaluateBudgets(budgets, steps) {
  if (!budgets || !steps.length) return [];
  const out = [];
  for (const b of BUDGETS) {
    const cfg = budgets[b.name];
    if (!cfg || cfg.mode === "off") continue;
    let actual = null;
    let step = null;
    let top = -Infinity;
    for (const s of steps) {
      const v = b.value(s);
      if (v === null || v === undefined) continue;
      if (b.total) actual = (actual ?? 0) + v;
      else if (v > (actual ?? -Infinity)) actual = v;
      if (v > top) {
        top = v;
        step = s.index;
      }
    }
    if (b.total && actual === 0) step = null; // nothing happened: no step to point at
    out.push({ name: b.name, max: cfg.max, actual, mode: cfg.mode, breached: actual !== null && actual > cfg.max, step });
  }
  return out;
}

/** "LCP 3612 ms > 2500 ms" / "console errors 2 > 0" */
export function budgetText(x) {
  const b = BY_NAME.get(x.name);
  const u = b?.unit ? ` ${b.unit}` : "";
  return `${b?.label ?? x.name} ${x.actual ?? "–"}${u} ${x.breached ? ">" : "≤"} ${x.max}${u}`;
}
