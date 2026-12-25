// `qagaze plan`: what a QA run would do, before it does anything. The flows it will run and what
// each does to data, the flows it won't run and why (mode, a missing .env.qa name, not built, a
// chain), what only the user can give, and what the coverage map says isn't covered yet. No
// browser, no app start: the agent shows this to the user before the first run.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { appHealth, restartPlan } from "./app.mjs";
import { leftOutFlows, listFlows, missingEnv, orderFlows, selectFlows, syntaxErrors } from "./flows.mjs";
import { flowData, MODE_TEXT, modeProblem, modeWarning } from "./modes.mjs";
import { isBuildRun } from "./run.mjs";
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

/**
 * The plan as data: { baseUrl, app, appWarning, mode, modeWarning, run[], skip[], needs[], gaps[] }. `parse`: also look for
 * scripts Node can't parse, which starts a process for each; the dashboard asks for a plan every few seconds.
 */
export async function buildPlan(qaDir, { only, tag, mode: modeArg, url, build = false, probe = true, parse = false } = {}) {
  const config = withUrl(loadConfig(qaDir), url);
  if (modeArg !== undefined && modeProblem(modeArg)) throw new UsageError(`--mode: ${modeProblem(modeArg)}`);
  const mode = modeArg ?? config.mode;
  const envFile = parseEnvFile(path.join(qaDir, ".env.qa"));
  const flows = selectFlows(orderFlows(listFlows(qaDir)), { only, tag });

  // `run --only <one id>` builds that flow: it runs whatever its state is and even when it's switched off.
  const left = leftOutFlows(flows, { config, mode, envFile, building: isBuildRun(only), build });
  const broken = parse ? await syntaxErrors(flows.filter((f) => !left.has(f.id))) : new Map();
  const run = [];
  const skip = [];
  for (const f of flows) {
    const row = { id: f.id, title: f.title, data: flowData(f), dataSet: !!f.data, uses: f.requires, build: build && f.state !== "ok" };
    const out = left.get(f.id);
    if (!out) run.push({ ...row, syntaxError: broken.get(f.id) ?? null });
    else skip.push({ ...row, why: out.why + (out.kind === "unbuilt" && f.spec && f.script ? ` (${f.state})` : "") });
  }

  for (const f of flows) if (f.restart === "before" && !left.has(f.id)) restartPlan(config, f.id); // a config error, as in the run

  let app = "not checked";
  const health = probe ? await appHealth(config.app) : {};
  if (probe) {
    app = health.up ? "up" : config.urlOverride ? "not answering at that URL" : config.app.start ? `not up; QAGaze starts it with \`${config.app.start}\`` : "not up, and there's no app.start: start it and pass --url";
  }

  const needs = [];
  const leftFor = (kind) => flows.filter((f) => left.get(f.id)?.kind === kind);
  const missing = new Set(leftFor("env").flatMap((f) => missingEnv(f, envFile)));
  if (missing.size) needs.push(`copy into qagaze/.env.qa from your env file (test accounts and keys only): ${[...missing].join(", ")}`);
  for (const [m, data] of [["standard", "write"], ["full", "setup"]]) {
    const ids = leftFor("mode").filter((f) => flowData(f) === data).map((f) => f.id);
    const then = []; // the flows that only wait for these: they'd run too
    for (const f of leftFor("after")) if (f.after.every((d) => !left.has(d) || ids.includes(d) || then.includes(d))) then.push(f.id);
    if (ids.length) needs.push(`mode ${m} to run ${ids.join(", ")}${then.length ? `, and then ${then.join(", ")}` : ""}${m === "full" ? " (lets QA sign up test accounts and seed or reset data)" : " (lets QA create and clean up its own test data)"}`);
  }
  if (app.startsWith("not up, and")) needs.push("a running app: start it the way you usually do and send the URL (not production)");
  if (app === "not answering at that URL") needs.push(`the app answering at ${health.problem} (is it running, and reachable from here?)`);
  const unlabelled = flows.filter((f) => f.spec && !f.data).map((f) => f.id);

  return { baseUrl: config.app.baseUrl, urlOverride: !!config.urlOverride, app, appWarning: health.warning ?? null, mode, modeText: MODE_TEXT[mode], modeWarning: modeWarning(mode, config.app.baseUrl, run), run, skip, needs, gaps: coverageGaps(qaDir), unlabelled };
}

/** The "not yet:" parts of knowledge/app.md lines: what the coverage map says no flow covers. */
export function coverageGaps(qaDir) {
  const p = path.join(qaDir, "knowledge", "app.md");
  if (!existsSync(p)) return [];
  const text = readFileSync(p, "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const gaps = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /not (?:yet|covered)\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    // The label ends at the first `:` or `(` outside backticks: `/orders/:id` is one label.
    const what = (/^(?:`[^`]*`|[^:(`])+/.exec(line.replace(/^\s*[-*]\s*/, ""))?.[0] ?? "").replace(/`/g, "").trim();
    gaps.push(`${what}: ${m[1].trim()}`);
  }
  return gaps;
}

export async function cmdPlan(argv) {
  const args = parseArgs(argv, { only: "list", tag: "list", mode: "string", url: "string", build: "bool", json: "bool", help: "bool" }, { hint: (ids) => `did you mean --only ${ids.join(",")}?` });
  if (args.help) return console.log(PLAN_HELP), 0;
  const qaDir = findQaDir();
  const plan = await buildPlan(qaDir, { only: args.only, tag: args.tag, mode: args.mode, url: args.url, build: !!args.build, parse: true });
  if (args.json) return console.log(JSON.stringify(plan, null, 2)), 0;

  console.log(`QA plan · ${plan.baseUrl}${plan.urlOverride ? " (--url)" : ""} · app ${plan.app}`);
  console.log(`mode ${c.bold(plan.mode)}: ${plan.modeText}`);
  for (const w of [plan.appWarning, plan.modeWarning]) if (w) console.log(c.yellow(`! ${w}`));
  const w = Math.max(4, ...[...plan.run, ...plan.skip].map((f) => f.id.length));
  const line = (f, tail) => `  ${f.id.padEnd(w)}  ${f.data.padEnd(5)}  ${f.title}${tail ? c.dim(`  ${tail}`) : ""}`;
  console.log(`\nWill run (${plan.run.length}):`);
  if (!plan.run.length) console.log(c.dim("  nothing"));
  for (const f of plan.run) {
    console.log(line(f, [f.build && "build first", f.uses.length && `uses ${f.uses.join(", ")}`].filter(Boolean).join(" · ")));
    if (f.syntaxError) console.log(c.yellow(`  ${"".padEnd(w)}  ! it will fail, its script is broken: ${f.syntaxError}`));
  }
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
