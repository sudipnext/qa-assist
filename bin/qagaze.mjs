#!/usr/bin/env node
// qagaze (QAGaze): scripted browser QA with Playwright, judged by your coding agent.
import { cmdDoctor, cmdFlows, cmdInit, cmdInstallSkill, cmdNew, cmdStamp, cmdUpdate, cmdUpgrade } from "../src/commands.mjs";
import { cmdCrawl } from "../src/crawl.mjs";
import { cmdDiscover } from "../src/discover.mjs";
import { cmdDecide, cmdDecisions } from "../src/decisions.mjs";
import { cmdBugs } from "../src/knowledge.mjs";
import { cmdKnowledge, cmdRecall } from "../src/recall.mjs";
import { cmdReport } from "../src/report.mjs";
import { cmdStop, cmdWatch } from "../src/live.mjs";
import { cmdPlan } from "../src/plan.mjs";
import { cmdDashboard, cmdInbox } from "../src/dashboard.mjs";
import { cmdTriage } from "../src/triage.mjs";
import { cmdRun } from "../src/run.mjs";
import { c, errorText, PKG, UsageError } from "../src/util.mjs";

const HELP = `QAGaze ${PKG.version}: scripted browser QA with Playwright, judged by your coding agent

Usage: qagaze <command> [options]   (each command takes --help)

  init            create qagaze/ in this repo
  new <id>        new flow spec from the template
  flows           list flows and their script state (ok / missing / stale / drift …)
  stamp <id>      mark a script as written from the current flow spec
  discover        list local ports that answer HTTP (read-only; helps pick app.baseUrl)
  doctor          check Playwright, browser, config, .env.qa, app, flows
  plan            what a run would test and skip, in which mode, and what it needs from you
  run             start the app, run the scripts, collect screenshots + evidence
  crawl           start the app, visit every linked page: screenshots, broken links, errors
  watch [run]     what a run is doing now; --follow prints each step as it ends
  stop [run]      stop the flow that is running now (recorded as stopped, not failed)
  report [run]    validate judgments.json, rebuild report.html, update the bug ledger
  bugs            list the bug ledger (qagaze/knowledge/bugs): open, regressed, fixed…
  decide <bug>    record a decision on a finding: intended, ignore, false-positive, accept-until
  triage <bug>    set a bug's priority (p0-p3) or override its severity (knowledge/bugs)
  dashboard       a local page to follow QA live and steer it (plan, findings, triage, messages)
  inbox           what the user did or asked in the dashboard since you last looked
  decisions       list the decisions; expired ones are flagged
  recall <flow>   a short brief from the knowledge store for a flow, --route, --files or --changed
  knowledge       what the knowledge store holds; --check lists what to clean up
  update          refresh the files QAGaze owns in this repo (lib/qa.mjs, AGENTS.md, PRACTICES.md)
  upgrade         update the installed qagaze itself (install.sh installs)
  install-skill   install the agent skill (Claude Code, Codex, Hermes, ~/.agents)
`;

const commands = { init: cmdInit, new: cmdNew, flows: cmdFlows, stamp: cmdStamp, discover: cmdDiscover, doctor: cmdDoctor, plan: cmdPlan, dashboard: cmdDashboard, inbox: cmdInbox, triage: cmdTriage, run: cmdRun, crawl: cmdCrawl, watch: cmdWatch, stop: cmdStop, report: cmdReport, bugs: cmdBugs, decide: cmdDecide, decisions: cmdDecisions, recall: cmdRecall, knowledge: cmdKnowledge, update: cmdUpdate, upgrade: cmdUpgrade, "install-skill": cmdInstallSkill };

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
  console.log(HELP);
  process.exit(0);
}
if (cmd === "-v" || cmd === "--version") {
  console.log(PKG.version);
  process.exit(0);
}
// Nobody reads our output any more (`qagaze run | head`, a closed terminal): a run still finishes and stops the app, the rest just end.
for (const s of [process.stdout, process.stderr])
  s.on("error", (e) => {
    if (!["EPIPE", "EIO", "EOF", "ERR_STREAM_DESTROYED"].includes(e.code)) throw e;
    if (!["run", "crawl", "dashboard"].includes(cmd)) process.exit(0);
  });
const fn = Object.hasOwn(commands, cmd) && commands[cmd];
if (!fn) {
  console.error(`unknown command: ${cmd}\n\n${HELP}`);
  process.exit(2);
}
try {
  process.exitCode = (await fn(rest)) ?? 0;
} catch (e) {
  if (e instanceof UsageError) {
    console.error(c.red(`qagaze: ${e.message}`));
    process.exitCode = 2;
  } else {
    console.error(errorText(e));
    process.exitCode = 1;
  }
}
