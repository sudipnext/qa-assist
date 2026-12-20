// init / update / new / flows / stamp / doctor / install-skill
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isUp, restartPlan } from "./app.mjs";
import { K6_EXT, LEGACY_K6_REASON, legacyK6Hint, listFlows, orderFlows, SCRIPT_EXT, stampScript } from "./flows.mjs";
import { ensureKnowledge, migrateNotes } from "./recall.mjs";
import { playwrightChromium, playwrightVersion, resolveBrowser } from "./run.mjs";
import { c, displayCheck, findQaDir, git, loadConfig, parseArgs, parseEnvFile, PKG, PKG_ROOT, QA_DIR_NAME, resolveHeaded, SECRET_KEY_RE, UsageError } from "./util.mjs";

const TEMPLATE_DIR = path.join(PKG_ROOT, "templates", QA_DIR_NAME);
const RUNTIME = path.join(PKG_ROOT, "runtime", "qa.mjs");
const SKILL_DIR = path.join(PKG_ROOT, "skills", "qa-assist");
/** Files owned by qa-assist (refreshed by `update`); everything else in qa-assist/ belongs to the repo. */
const MANAGED = ["AGENTS.md", "lib/qa.mjs", "flows/_template.md"];

// ---------------------------------------------------------------- init

export function cmdInit(argv) {
  const args = parseArgs(argv, { force: "bool", "link-agents": "bool", dir: "string", help: "bool" });
  if (args.help)
    return console.log(`qa-assist init [--dir <repo root>] [--force] [--link-agents]

Creates <repo>/qa-assist/ (config, agent instructions, flow runtime, flow template).
--force        overwrite existing files
--link-agents  add a one-line pointer to qa-assist/AGENTS.md in the repo's AGENTS.md / CLAUDE.md`), 0;
  const root = path.resolve(args.dir ?? git(["rev-parse", "--show-toplevel"], process.cwd()) ?? process.cwd());
  const qaDir = path.join(root, QA_DIR_NAME);
  const created = [];
  const kept = [];
  const migrated = migrateNotes(qaDir);
  copyTree(TEMPLATE_DIR, qaDir, (rel, from, to) => {
    const shown = rel.replace(/(^|\/)_gitignore$/, "$1.gitignore");
    // The knowledge store is the repo's own record: --force never overwrites it.
    if (existsSync(to) && (!args.force || rel.split(path.sep)[0] === "knowledge")) return kept.push(shown), false;
    created.push(shown);
    return true;
  });
  const lib = path.join(qaDir, "lib", "qa.mjs");
  if (!existsSync(lib) || args.force) {
    mkdirSync(path.dirname(lib), { recursive: true });
    copyFileSync(RUNTIME, lib);
    created.push("lib/qa.mjs");
  } else kept.push("lib/qa.mjs");
  writeFileSync(path.join(qaDir, ".qa-assist-version"), `${PKG.version}\n`);
  // Record how the agent should call the CLI: the installed launcher sets QA_ASSIST_CLI=qa-assist.
  const cfgPath = path.join(qaDir, "qa.config.json");
  if (process.env.QA_ASSIST_CLI && created.includes("qa.config.json")) {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.cli = process.env.QA_ASSIST_CLI;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  }

  console.log(`${c.green("✓")} ${path.relative(process.cwd(), qaDir) || "."}/  (qa-assist ${PKG.version})`);
  for (const f of created) console.log(`  + ${f}`);
  if (migrated) console.log(`  ${migrated}`);
  if (kept.length) console.log(c.dim(`  kept ${kept.length} existing file(s); use --force to overwrite (knowledge/ is never overwritten)`));
  if (args["link-agents"]) linkAgents(root);
  console.log(`
Next (or ask your agent: "start QA": it works these out from the repo and asks you once):
  1. Fill in qa-assist/qa.config.json: where the app runs (baseUrl) and, if qa-assist should start it,
     app.start. App already running locally? \`qa-assist discover\` lists local ports that answer HTTP.
  2. Create qa-assist/.env.qa and copy into it the variables the tests need from your app's env file,
     keeping their names (test accounts and keys only; gitignored).
  3. Headed or headless: browser.headed in qa-assist/qa.config.json (default false: headless).
  4. Describe what to test in qa-assist/flows/<id>.md (qa-assist new <id>), or let the agent propose flows.
  5. Ask your agent: "Start QA" (it follows qa-assist/AGENTS.md).
  Check the setup any time with: qa-assist doctor`);
  return 0;
}

function linkAgents(root) {
  const line = `\n## QA\nFor QA ("start QA", "QA this branch"), read and follow \`qa-assist/AGENTS.md\`.\n`;
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const p = path.join(root, name);
    if (name === "CLAUDE.md" && !existsSync(p)) continue;
    if (existsSync(p) && readFileSync(p, "utf8").includes("qa-assist/AGENTS.md")) continue;
    appendFileSync(p, existsSync(p) ? line : `# Agent notes${line}`);
    console.log(`  linked ${name}`);
  }
}

function copyTree(from, to, shouldWrite) {
  for (const name of readdirSync(from)) {
    const src = path.join(from, name);
    // npm drops .gitignore files from packages, so the template stores it as _gitignore.
    const dst = path.join(to, name === "_gitignore" ? ".gitignore" : name);
    if (statSync(src).isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyTree(src, dst, (rel, a, b) => shouldWrite(path.join(name, rel), a, b));
    } else if (shouldWrite(name, src, dst)) {
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
  }
}

// ---------------------------------------------------------------- update

export function cmdUpdate(argv) {
  const args = parseArgs(argv, { help: "bool" });
  if (args.help) return console.log("qa-assist update\n\nRefresh the files qa-assist owns: " + MANAGED.join(", ") + "\nRemoves lib/qa.js, the k6 runtime of qa-assist < 0.6.\nAdd the knowledge/ files this version expects (never overwriting); NOTES.md moves to knowledge/lessons.md."), 0;
  const qaDir = findQaDir();
  const old = existsSync(path.join(qaDir, ".qa-assist-version")) ? readFileSync(path.join(qaDir, ".qa-assist-version"), "utf8").trim() : "?";
  for (const rel of MANAGED) {
    const src = rel === "lib/qa.mjs" ? RUNTIME : path.join(TEMPLATE_DIR, rel);
    mkdirSync(path.dirname(path.join(qaDir, rel)), { recursive: true });
    copyFileSync(src, path.join(qaDir, rel));
    console.log(`  ↻ ${rel}`);
  }
  const legacyLib = path.join(qaDir, "lib", "qa.js");
  if (existsSync(legacyLib)) {
    rmSync(legacyLib);
    console.log(`  - lib/qa.js (the k6 runtime; flow scripts import lib/qa.mjs now)`);
  }
  const migrated = migrateNotes(qaDir);
  if (migrated) console.log(`  ${migrated.startsWith("NOTES.md →") ? "→" : c.yellow("!")} ${migrated}`);
  for (const rel of ensureKnowledge(qaDir, TEMPLATE_DIR)) console.log(`  + ${rel}`);
  writeFileSync(path.join(qaDir, ".qa-assist-version"), `${PKG.version}\n`);
  console.log(`${c.green("✓")} qa-assist ${old} → ${PKG.version}`);
  const legacy = listFlows(qaDir).filter((f) => f.state === "legacy-k6");
  if (legacy.length) console.log(c.yellow(`\n${legacy.length} flow(s) still have only a k6 script (${legacy.map((f) => f.id).join(", ")}): QA runs skip them until they're rebuilt as scripts/<id>${SCRIPT_EXT} ("build scripts")`));
  return 0;
}

// ---------------------------------------------------------------- upgrade

export function cmdUpgrade(argv) {
  const args = parseArgs(argv, { help: "bool" });
  if (args.help) return console.log("qa-assist upgrade\n\nUpdate the installed tool (git pull in its folder), then run `qa-assist update` in each repo."), 0;
  if (!existsSync(path.join(PKG_ROOT, ".git"))) {
    console.log("this copy wasn't installed with install.sh; with npx you always get the latest version");
    return 0;
  }
  execFileSync("git", ["-C", PKG_ROOT, "pull", "--ff-only"], { stdio: "inherit" });
  // The CLI runs flows with Playwright, a dependency: keep it in step with package.json.
  try {
    execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: PKG_ROOT, stdio: "inherit" });
  } catch {
    console.error(c.yellow(`npm install failed in ${PKG_ROOT}; run it there yourself, then \`qa-assist doctor\``));
  }
  const v = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;
  console.log(`${c.green("✓")} qa-assist ${v} in ${PKG_ROOT}; run \`qa-assist update\` in each repo to refresh lib/qa.mjs and AGENTS.md`);
  return 0;
}

// ---------------------------------------------------------------- new

export function cmdNew(argv) {
  const args = parseArgs(argv, { title: "string", help: "bool" });
  const id = args._[0];
  if (args.help || !id) return console.log("qa-assist new <id> [--title \"…\"]\n\nCreate qa-assist/flows/<id>.md from the template."), args.help ? 0 : 2;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new UsageError("flow id: lowercase letters, digits and dashes");
  const qaDir = findQaDir();
  const dst = path.join(qaDir, "flows", `${id}.md`);
  if (existsSync(dst)) throw new UsageError(`${path.relative(process.cwd(), dst)} already exists`);
  const tpl = readFileSync(path.join(qaDir, "flows", "_template.md"), "utf8");
  writeFileSync(dst, tpl.replace(/^id: .*$/m, `id: ${id}`).replace(/^title: .*$/m, `title: ${args.title ?? id.replace(/-/g, " ")}`));
  console.log(`${c.green("✓")} ${path.relative(process.cwd(), dst)}`);
  return 0;
}

// ---------------------------------------------------------------- flows / stamp

export function cmdFlows(argv) {
  const args = parseArgs(argv, { json: "bool", help: "bool" });
  if (args.help) return console.log(`qa-assist flows [--json]\n\nList flows in run order (\`after\`, ties by id) with their script state: ok, missing-script, stale,\nunstamped, drift (the script's steps no longer match the spec's numbered steps), no-spec,\nlegacy-k6 (only a scripts/<id>${K6_EXT} from qa-assist < 0.6: QA runs skip it until it's rebuilt as\nscripts/<id>${SCRIPT_EXT}); plus after, restart and timeout when set. When both files exist, the\n${SCRIPT_EXT} script is used and the ${K6_EXT} one is ignored.`), 0;
  const qaDir = findQaDir();
  const flows = orderFlows(listFlows(qaDir));
  const rel = (p) => p && path.relative(qaDir, p);
  if (args.json) return console.log(JSON.stringify(flows.map(({ id, title, tags, requires, after, restart, timeout, state, drift, spec, script, k6Script, ignoredK6 }) => ({ id, title, tags, requires, after, restart, timeout, state, drift, spec: rel(spec), script: rel(script), k6Script: rel(k6Script) ?? null, ignoredK6: rel(ignoredK6) ?? null })), null, 2)), 0;
  if (!flows.length) return console.log("no flows yet: add qa-assist/flows/<id>.md (qa-assist new <id>)"), 0;
  const tone = { ok: c.green, "missing-script": c.red, stale: c.yellow, unstamped: c.yellow, drift: c.yellow, "no-spec": c.dim, "legacy-k6": c.yellow };
  const w = Math.max(...flows.map((f) => f.id.length));
  for (const f of flows) {
    const run = [f.after.length && `after ${f.after.join(", ")}`, f.restart && `restart ${f.restart}`, f.timeout && `timeout ${f.timeout}`].filter(Boolean).join(" · ");
    console.log(`${f.id.padEnd(w)}  ${(tone[f.state] ?? String)(f.state.padEnd(14))} ${c.dim(f.title)}${f.tags.length ? c.dim(`  [${f.tags.join(", ")}]`) : ""}${run ? `  ${run}` : ""}`);
    if (f.state === "drift") for (const p of f.drift) console.log(c.dim(`${" ".repeat(w)}    - ${p}`));
    if (f.state === "legacy-k6") console.log(c.dim(`${" ".repeat(w)}    - ${LEGACY_K6_REASON}: QA runs skip it`));
    if (f.ignoredK6) console.log(c.dim(`${" ".repeat(w)}    - ${rel(f.ignoredK6)} ignored: ${rel(f.script)} is used; delete the k6 file`));
  }
  const todo = flows.filter((f) => f.state !== "ok" && f.state !== "no-spec");
  if (todo.length) console.log(c.dim(`\n${todo.length} flow(s) need a script written or refreshed; then run \`qa-assist stamp <id>\``));
  return 0;
}

export function cmdStamp(argv) {
  const args = parseArgs(argv, { all: "bool", help: "bool" });
  if (args.help || (!args.all && !args._.length))
    return console.log(`qa-assist stamp <id…> | --all

Mark scripts as written from the current version of their flow spec. Refuses (exit 1, listing why) when
the script doesn't follow the spec's numbered steps: every spec step "N." must be exactly one
step("N. …") in the script, in the spec's order; helper steps start with "setup:" or "0.". Works on
scripts/<id>${SCRIPT_EXT} only: a k6 script from qa-assist < 0.6 (scripts/<id>${K6_EXT}) is refused with
how to rewrite it.`), args.help ? 0 : 2;
  const qaDir = findQaDir();
  const flows = listFlows(qaDir);
  const pick = args.all ? flows.filter((f) => f.script) : args._.map((id) => flows.find((f) => f.id === id) ?? (() => { throw new UsageError(`unknown flow ${id}`); })());
  let refused = 0;
  for (const f of pick) {
    if (f.state === "legacy-k6") {
      refused++;
      console.error(`${c.red("✗")} ${f.id}: not stamped: ${legacyK6Hint(f.id)}`);
      continue;
    }
    if (f.script && f.drift.length) {
      refused++;
      console.error(`${c.red("✗")} ${f.id}: not stamped: scripts/${path.basename(f.script)} doesn't follow flows/${path.basename(f.spec)} step by step`);
      for (const p of f.drift) console.error(`    - ${p}`);
      continue;
    }
    console.log(`${c.green("✓")} ${stampScript(f)}`);
  }
  if (args.all) {
    const legacy = flows.filter((f) => f.state === "legacy-k6");
    if (legacy.length) console.error(c.yellow(`not stamped: ${legacy.map((f) => f.id).join(", ")} (only a ${K6_EXT} script: rewrite it as scripts/<id>${SCRIPT_EXT}, then stamp it)`));
  }
  if (refused && pick.some((f) => f.drift.length))
    console.error(`\nOne step() per numbered spec step, titled with its number ("3. …") and in the spec's order; sub-checks go
inside it. Helper steps the spec doesn't describe start with "setup:" or "0.". Fix the script, then stamp again.`);
  return refused ? 1 : 0;
}

// ---------------------------------------------------------------- doctor

export async function cmdDoctor(argv) {
  const args = parseArgs(argv, { help: "bool" });
  if (args.help) return console.log("qa-assist doctor\n\nCheck Node, Playwright, a Chromium browser, the config, .env.qa key names (never values), the app and the flows."), 0;
  let bad = 0;
  const ok = (m) => console.log(`${c.green("✓")} ${m}`);
  const warn = (m) => console.log(`${c.yellow("!")} ${m}`);
  const fail = (m) => (bad++, console.log(`${c.red("✗")} ${m}`));

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  nodeMajor >= 20 ? ok(`node ${process.versions.node}`) : fail(`node ${process.versions.node}: need >= 20`);
  const pw = playwrightVersion();
  pw ? ok(`playwright ${pw}`) : fail(`Playwright doesn't resolve from ${PKG_ROOT}. Fix: npm install --omit=dev --prefix ${JSON.stringify(PKG_ROOT)}`);

  const qaDir = findQaDir(process.cwd(), { required: false });
  if (!qaDir) {
    fail("no qa-assist/ in this repo: run `qa-assist init`");
    return 1;
  }
  let config;
  try {
    config = loadConfig(qaDir);
    ok(`config ${path.relative(process.cwd(), path.join(qaDir, "qa.config.json"))}`);
  } catch (e) {
    fail(e.message);
    return 1;
  }
  try {
    const browser = await resolveBrowser(config);
    ok(`browser ${browser.path ?? (await playwrightChromium())} (${browser.from})`);
  } catch (e) {
    fail(e.message);
  }

  const ver = existsSync(path.join(qaDir, ".qa-assist-version")) ? readFileSync(path.join(qaDir, ".qa-assist-version"), "utf8").trim() : null;
  ver === PKG.version ? ok(`runtime lib ${ver}`) : warn(`qa-assist/lib is from ${ver ?? "an unknown version"}, CLI is ${PKG.version}: run \`qa-assist update\``);
  if (!existsSync(path.join(qaDir, "lib", "qa.mjs"))) warn("qa-assist/lib/qa.mjs is missing (flow scripts import it): run `qa-assist update`");
  if (existsSync(path.join(qaDir, "lib", "qa.js"))) warn("qa-assist/lib/qa.js is the k6 runtime from qa-assist < 0.6: run `qa-assist update` (it removes it)");

  const envPath = path.join(qaDir, ".env.qa");
  const env = parseEnvFile(envPath);
  if (!existsSync(envPath)) warn(".env.qa missing: create qa-assist/.env.qa and copy into it the variables the tests need from your app's env file, keeping their names (fine if no flow needs secrets)");
  else {
    const keys = Object.entries(env).filter(([, v]) => v !== "").map(([k]) => k);
    ok(`.env.qa sets: ${keys.length ? keys.map((k) => (SECRET_KEY_RE.test(k) ? `${k} (secret)` : k)).join(", ") : "nothing"}`);
  }
  const headed = resolveHeaded({ config, envFile: env });
  const headedFrom = (process.env.QA_HEADED ?? env.QA_HEADED ?? "").trim() ? "QA_HEADED" : "qa.config.json browser.headed";
  if (!headed) ok(`browser headless (${headedFrom}; \`run --headed\` to watch once)`);
  else {
    const d = displayCheck({ env: { ...process.env, ...env } });
    d.ok ? ok(`browser headed (${headedFrom}): ${d.message}`) : warn(`${d.message}. Fix: ${d.fix}`);
  }
  const ignored = git(["check-ignore", "-q", envPath], qaDir) !== null;
  if (git(["rev-parse", "--is-inside-work-tree"], qaDir) === "true" && !ignored) fail("qa-assist/.env.qa is NOT gitignored");

  const up = await isUp(config.app.baseUrl, config.app.healthPath);
  if (up) ok(`app is up at ${config.app.baseUrl}`);
  else if (config.app.start) warn(`app not up at ${config.app.baseUrl}; \`qa-assist run\` will start it with: ${config.app.start}`);
  else fail(`app not up at ${config.app.baseUrl} and qa.config.json has no app.start`);

  const flows = listFlows(qaDir);
  if (!flows.length) warn("no flows yet: add qa-assist/flows/<id>.md");
  try {
    orderFlows(flows);
    for (const f of flows) if (f.restart === "before") restartPlan(config, f.id);
  } catch (e) {
    fail(e.message);
  }
  for (const f of flows) {
    const missing = f.requires.filter((k) => !env[k] && !process.env[k]);
    if (f.state === "ok" && !missing.length) ok(`flow ${f.id}`);
    else if (f.state === "missing-script") warn(`flow ${f.id}: no script yet (scripts/${f.id}${SCRIPT_EXT})`);
    else if (f.state === "drift") warn(`flow ${f.id}: script drift (its steps don't match the spec's: \`qa-assist flows\` lists why)`);
    else if (f.state === "legacy-k6") warn(`flow ${f.id}: ${LEGACY_K6_REASON} (QA runs skip it): ${legacyK6Hint(f.id)}`);
    else if (f.state !== "ok") warn(`flow ${f.id}: script ${f.state}`);
    if (f.ignoredK6) warn(`flow ${f.id}: scripts/${path.basename(f.ignoredK6)} is ignored (scripts/${path.basename(f.script)} is used); delete it`);
    if (missing.length) warn(`flow ${f.id}: needs ${missing.join(", ")} in .env.qa (it will skip)`);
  }
  console.log(bad ? c.red(`\n${bad} problem(s)`) : c.green("\nready"));
  return bad ? 1 : 0;
}

// ---------------------------------------------------------------- install-skill

const SKILL_HOMES = {
  claude: path.join(os.homedir(), ".claude", "skills"),
  codex: path.join(os.homedir(), ".codex", "skills"),
  hermes: path.join(os.homedir(), ".hermes", "skills"),
  agents: path.join(os.homedir(), ".agents", "skills"),
};

export function cmdInstallSkill(argv) {
  const args = parseArgs(argv, { agent: "list", project: "bool", help: "bool" });
  if (args.help)
    return console.log(`qa-assist install-skill [--agent claude,codex,hermes,agents] [--project]

Copy the qa-assist skill into each agent's skills folder (default: every agent whose folder exists).
--project  install into ./.claude/skills and ./.agents/skills of the current repo instead`), 0;
  const targets = args.project
    ? [path.join(process.cwd(), ".claude", "skills"), path.join(process.cwd(), ".agents", "skills")]
    : (args.agent?.length ? args.agent : Object.keys(SKILL_HOMES).filter((a) => existsSync(path.dirname(SKILL_HOMES[a])))).map((a) => {
        if (!SKILL_HOMES[a]) throw new UsageError(`unknown agent ${a} (claude, codex, hermes, agents)`);
        return SKILL_HOMES[a];
      });
  if (!targets.length) throw new UsageError("no agent folders found (~/.claude, ~/.codex, ~/.hermes, ~/.agents); pass --agent");
  for (const t of targets) {
    const dst = path.join(t, "qa-assist");
    mkdirSync(dst, { recursive: true });
    cpSync(SKILL_DIR, dst, { recursive: true });
    console.log(`${c.green("✓")} ${dst}`);
  }
  return 0;
}
