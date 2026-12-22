// `qagaze plan`: what a QA run would do, before it does anything. The flows it will run and what
// each does to data, the flows it won't run and why (mode, a missing .env.qa name, not built, a
// chain), what only the user can give, and what the coverage map says isn't covered yet. No
// browser, no app start: the agent shows this to the user before the first run.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isUp } from "./app.mjs";
import { listFlows, orderFlows } from "./flows.mjs";
import { DATA_TEXT, flowData, MODE_TEXT, modeBlocker, modeProblem, modeWarning } from "./modes.mjs";
import { isBuildRun, unbuiltReason } from "./run.mjs";
import { c, findQaDir, loadConfig, parseArgs, parseEnvFile, UsageError, withUrl } from "./util.mjs";

export const PLAN_HELP = `qagaze plan [--only <ids>] [--tag <tags>] [--mode <mode>] [--url <base>] [--build] [--json]

What a QA run would do, without running anything: where it tests and in which mode, the flows it
will run and what each does to data (front matter \`data: read | write | setup\`), the flows it won't
run and why, what it needs from you (.env.qa names, a mode, a running app), and the gaps the
coverage map (knowledge/app.md, lines with "not yet:") lists. Show it to the user before the first
run, and whenever the mode, the URL or the flow set changes.

  --only, --tag, --mode, --url   as for \`qagaze run\`
  --build     plan a "build scripts" pass: unbuilt flows count as "will run" (built first)
  --json      machine-readable

Modes (qa.config.json "mode", or --mode for one run):
  read-only   ${MODE_TEXT["read-only"]}
  standard    ${MODE_TEXT.standard}
  full        ${MODE_TEXT.full}

Exit: 0 always (it's a plan), 2 usage/config.`;

/** The plan as data: { baseUrl, app, mode, modeWarning, run[], skip[], needs[], gaps[] }. */
export async function buildPlan(qaDir, { only, tag, mode: modeArg, url, build = false, probe = true } = {}) {
  const config = withUrl(loadConfig(qaDir), url);
  if (modeArg !== undefined && modeProblem(modeArg)) throw new UsageError(`--mode: ${modeProblem(modeArg)}`);
  const mode = modeArg ?? config.mode;
  const env = parseEnvFile(path.join(qaDir, ".env.qa"));
  const all = orderFlows(listFlows(qaDir));
  const unknown = (only ?? []).filter((id) => !all.some((f) => f.id === id));
  if (unknown.length) throw new UsageError(`unknown flow id(s): ${unknown.join(", ")}`);
  const flows = all.filter((f) => f.state !== "no-spec" && (!only?.length || only.includes(f.id)) && (!tag?.length || f.tags.some((t) => tag.includes(t))));

  // `run --only <one id>` builds that flow: it runs whatever its state is and even when it's switched off.
  const building = isBuildRun(only);
  const run = [];
  const skip = [];
  const missingNames = new Set();
  const modeNeeded = new Map(); // flow id -> mode it needs
  const out = new Set();
  for (const f of flows) {
    const data = flowData(f);
    const missing = f.requires.filter((k) => !env[k] && !process.env[k]);
    const blockedAfter = f.after.find((d) => out.has(d));
    let why = null;
    const runsUnbuilt = build || (building && f.script && f.state !== "legacy-k6");
    if (!building && config.disabled[f.id] !== undefined) why = `disabled: ${config.disabled[f.id] || "switched off"}`;
    else if (f.state !== "ok" && !runsUnbuilt) why = f.state === "missing-script" ? "not built yet" : `${unbuiltReason(f)} (${f.state})`;
    else if (modeBlocker(mode, f)) {
      why = `needs mode ${data === "setup" ? "full" : "standard"} (it ${DATA_TEXT[data]})`;
      modeNeeded.set(f.id, data === "setup" ? "full" : "standard");
    } else if (f.restart === "before" && config.urlOverride) why = "restarts the app, which QAGaze doesn't run with --url";
    else if (missing.length) {
      why = `missing in .env.qa: ${missing.join(", ")}`;
      missing.forEach((k) => missingNames.add(k));
    } else if (blockedAfter) why = `runs after ${blockedAfter}, which won't run`;
    const row = { id: f.id, title: f.title, data, dataSet: !!f.data, uses: f.requires, build: build && f.state !== "ok" };
    if (why) skip.push({ ...row, why }), out.add(f.id);
    else run.push(row);
  }

  let app = "not checked";
  if (probe) {
    const up = await isUp(config.app.baseUrl, config.app.healthPath);
    app = up ? "up" : config.urlOverride ? "not answering at that URL" : config.app.start ? `not up; QAGaze starts it with \`${config.app.start}\`` : "not up, and there's no app.start: start it and pass --url";
  }

  const needs = [];
  if (missingNames.size) needs.push(`copy into qagaze/.env.qa from your env file (test accounts and keys only): ${[...missingNames].join(", ")}`);
  for (const m of ["standard", "full"]) {
    const ids = [...modeNeeded].filter(([, need]) => need === m).map(([id]) => id);
    if (ids.length) needs.push(`mode ${m} to run ${ids.join(", ")}${m === "full" ? " (lets QA sign up test accounts and seed or reset data)" : " (lets QA create and clean up its own test data)"}`);
  }
  if (app.startsWith("not up, and")) needs.push("a running app: start it the way you usually do and send the URL (not production)");
  if (app === "not answering at that URL") needs.push(`the app answering at ${config.app.baseUrl}${config.app.healthPath === "/" ? "" : config.app.healthPath} (is it running, and reachable from here?)`);
  const unlabelled = flows.filter((f) => !f.data).map((f) => f.id);

  return { baseUrl: config.app.baseUrl, urlOverride: !!config.urlOverride, app, mode, modeText: MODE_TEXT[mode], modeWarning: modeWarning(mode, config.app.baseUrl), run, skip, needs, gaps: coverageGaps(qaDir), unlabelled };
}

/** The "not yet:" parts of knowledge/app.md lines: what the coverage map says no flow covers. */
export function coverageGaps(qaDir) {
  const p = path.join(qaDir, "knowledge", "app.md");
  if (!existsSync(p)) return [];
  const text = readFileSync(p, "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const gaps = [];
  for (const line of text.split("\n")) {
    const m = /not (?:yet|covered)\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    const what = line.replace(/^\s*[-*]\s*/, "").split(/[:(]/)[0].replace(/`/g, "").trim();
    gaps.push(`${what}: ${m[1].trim()}`);
  }
  return gaps;
}

export async function cmdPlan(argv) {
  const args = parseArgs(argv, { only: "list", tag: "list", mode: "string", url: "string", build: "bool", json: "bool", help: "bool" });
  if (args.help) return console.log(PLAN_HELP), 0;
  const qaDir = findQaDir();
  const plan = await buildPlan(qaDir, { only: args.only, tag: args.tag, mode: args.mode, url: args.url, build: !!args.build });
  if (args.json) return console.log(JSON.stringify(plan, null, 2)), 0;

  console.log(`QA plan · ${plan.baseUrl}${plan.urlOverride ? " (--url)" : ""} · app ${plan.app}`);
  console.log(`mode ${c.bold(plan.mode)}: ${plan.modeText}`);
  if (plan.modeWarning) console.log(c.yellow(`! ${plan.modeWarning}`));
  const w = Math.max(4, ...[...plan.run, ...plan.skip].map((f) => f.id.length));
  const line = (f, tail) => `  ${f.id.padEnd(w)}  ${f.data.padEnd(5)}  ${f.title}${tail ? c.dim(`  ${tail}`) : ""}`;
  console.log(`\nWill run (${plan.run.length}):`);
  if (!plan.run.length) console.log(c.dim("  nothing"));
  for (const f of plan.run) console.log(line(f, [f.build && "build first", f.uses.length && `uses ${f.uses.join(", ")}`].filter(Boolean).join(" · ")));
  if (plan.skip.length) {
    console.log(`\nWon't run (${plan.skip.length}):`);
    for (const f of plan.skip) console.log(line(f, f.why));
  }
  if (plan.needs.length) {
    console.log(`\nNeeds from you:`);
    for (const n of plan.needs) console.log(`  - ${n}`);
  }
  if (plan.gaps.length) {
    console.log(`\nNot covered yet (knowledge/app.md):`);
    for (const g of plan.gaps) console.log(`  - ${g}`);
  }
  if (plan.unlabelled.length) console.log(c.dim(`\nNo \`data:\` in ${plan.unlabelled.join(", ")}: treated as write (add data: read | write | setup to the flow)`));
  return 0;
}
