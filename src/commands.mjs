// init / update / new / flows / stamp / doctor / install-skill
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { appHealth, checkAppCwd, restartPlan } from "./app.mjs";
import { idProblem, leftOutFlows, listFlows, missingEnv, orderFlows, SCRIPT_EXT, stampScript, switchedOff, syntaxErrors } from "./flows.mjs";
import { ensureKnowledge } from "./recall.mjs";
import { playwrightChromium, playwrightVersion, resolveBrowser } from "./run.mjs";
import { flowData, MODE_TEXT, modeWarning } from "./modes.mjs";
import { scrubText } from "./scrub.mjs";
import { c, displayCheck, findQaDir, git, loadConfig, newerThanCli, parseArgs, parseEnvFile, PKG, PKG_ROOT, QA_DIR_NAME, readJson, readQaVersion, readText, resolveHeaded, SECRET_KEY_RE, secretValues, shq, UsageError, VERSION_FILE, versionProblem, which, withUrl, writeFileSafe, writeQaVersion } from "./util.mjs";

const TEMPLATE_DIR = path.join(PKG_ROOT, "templates", QA_DIR_NAME);
const RUNTIME = path.join(PKG_ROOT, "runtime", "qa.mjs");
// The agent skill, installed under its folder name.
const SKILL_DIR = path.join(PKG_ROOT, "skills", QA_DIR_NAME);
/** Files owned by QAGaze (refreshed by `update`); everything else in qagaze/ belongs to the repo. */
const MANAGED = ["AGENTS.md", "PRACTICES.md", "lib/qa.mjs", "flows/_template.md"];

// ---------------------------------------------------------------- init

export function cmdInit(argv) {
  const args = parseArgs(argv, { force: "bool", "link-agents": "bool", dir: "string", help: "bool" });
  if (args.help)
    return console.log(`qagaze init [--dir <repo root>] [--force] [--link-agents]

Creates <repo>/qagaze/ (config, agent instructions, flow runtime, flow template). Its .gitignore keeps
.env.qa and reports/ out of git; both also go in this clone's .git/info/exclude, because a branch without
qagaze/ has no such .gitignore.
--dir <path>   the repo to set up (default: the git repo you're in, else this folder)
--force        overwrite existing files
--link-agents  add a one-line pointer to qagaze/AGENTS.md in the repo's AGENTS.md / CLAUDE.md`), 0;
  const root = path.resolve(args.dir ?? git(["rev-parse", "--show-toplevel"], process.cwd()) ?? process.cwd());
  const qaDir = path.join(root, QA_DIR_NAME);
  const created = [];
  const kept = [];
  copyTree(TEMPLATE_DIR, qaDir, (rel, from, to) => {
    const shown = rel.replaceAll(path.sep, "/").replace(/(^|\/)_gitignore$/, "$1.gitignore");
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
  // The version says which runtime and playbook the folder has: only new once all of them are.
  const old = readQaVersion(qaDir);
  const current = MANAGED.every((f) => created.includes(f));
  if (current) writeQaVersion(qaDir, PKG.version);
  // Record how the agent should call the CLI: the installed launcher sets QAGAZE_CLI=qagaze. The template's
  // npx command stays when that isn't on PATH (the file is committed, so no path of this machine).
  const cfgPath = path.join(qaDir, "qa.config.json");
  const launcher = process.env.QAGAZE_CLI;
  if (created.includes("qa.config.json") && launcher && commandFound(launcher, root)) {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.cli = launcher;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  }

  console.log(`${c.green("✓")} ${path.relative(process.cwd(), qaDir) || "."}/  (QAGaze ${current ? PKG.version : old ?? "version unknown"})`);
  for (const f of created) console.log(`  + ${f}`);
  excludeLocal(qaDir);
  if (kept.length) console.log(c.dim(`  kept ${kept.length} existing file(s); use --force to overwrite (knowledge/ is never overwritten)`));
  if (!current && old !== PKG.version) console.log(c.yellow(`  already set up with ${old ?? "an unknown version"}: ${newerThanCli(old) ? `newer than this CLI (${PKG.version}): run \`qagaze upgrade\`` : `run \`qagaze update\` for the ${PKG.version} runtime and playbook`}`));
  const ignored = ignoredByMistake(qaDir);
  if (ignored) console.log(c.yellow(`  ${ignored}`));
  if (created.includes("qa.config.json") && launcher && !commandFound(launcher, root)) console.log(c.yellow(`  "cli" in qa.config.json is \`${readJson(cfgPath)?.cli}\`: \`${launcher}\` isn't on your PATH`));
  if (args["link-agents"]) linkAgents(root);
  console.log(`
Next (or ask your agent: "start QA": it works these out from the repo and asks you once):
  1. Fill in qagaze/qa.config.json: where the app runs (baseUrl) and, if qagaze should start it,
     app.start. App already running locally? \`qagaze discover\` lists local ports that answer HTTP.
  2. Create qagaze/.env.qa and copy into it the variables the tests need from your app's env file,
     keeping their names (test accounts and keys only; gitignored).
  3. Headed or headless: browser.headed in qagaze/qa.config.json (default false: headless).
  4. Describe what to test in qagaze/flows/<id>.md (qagaze new <id>), or let the agent propose flows.
  5. Ask your agent: "Start QA" (it follows qagaze/AGENTS.md).
  Check the setup any time with: qagaze doctor`);
  return 0;
}

/**
 * What git must never pick up from the QA folder, as lines for the clone's own exclude file, which holds on every branch and
 * worktree. qagaze/.gitignore is a tracked file: on a branch without it, `git add -A` would commit .env.qa and the reports.
 * Returns { file, missing }, or null outside git.
 */
function localExcludes(qaDir) {
  const file = git(["rev-parse", "--git-path", "info/exclude"], qaDir);
  if (!file || git(["rev-parse", "--is-inside-work-tree"], qaDir) !== "true") return null;
  const at = git(["rev-parse", "--show-prefix"], qaDir).replace(/[\\*?[]/g, "\\$&"); // "qagaze/", as a pattern
  const p = path.resolve(qaDir, file);
  const has = existsSync(p) ? readText(p).split(/\r?\n/) : [];
  return { file: p, missing: [`/${at}.env.qa`, `/${at}reports/`].filter((l) => !has.includes(l)) };
}

/** Add what's missing there (init and update). A read-only .git (an agent's sandbox) is no reason to fail. */
function excludeLocal(qaDir) {
  const ex = localExcludes(qaDir);
  if (!ex?.missing.length) return;
  const shown = path.relative(process.cwd(), ex.file);
  try {
    mkdirSync(path.dirname(ex.file), { recursive: true });
    const text = existsSync(ex.file) ? readFileSync(ex.file, "utf8") : "";
    appendFileSync(ex.file, `${text && !text.endsWith("\n") ? "\n" : ""}# QAGaze's test secrets and run output, also on branches without its folder\n${ex.missing.join("\n")}\n`);
    console.log(`  + ${ex.missing.join(", ")} in ${shown}`);
  } catch (e) {
    console.log(c.yellow(`  couldn't add ${ex.missing.join(" and ")} to ${shown} (${e.code}): add them yourself, so git ignores them on every branch`));
  }
}

/** What to say when a pattern of the repo (`lib/`, `.env.*`) also keeps QAGaze's own files out of git, or null: a teammate's clone wouldn't have them. */
function ignoredByMistake(qaDir) {
  const at = path.basename(qaDir);
  if (git(["check-ignore", at], path.dirname(qaDir))) return `git ignores the whole ${at}/ folder: your flows, scripts and the bug ledger stay on this machine. To share them, take it out of .gitignore`;
  const files = git(["check-ignore", ...MANAGED, "qa.config.json", ".env.qa.example", VERSION_FILE], qaDir); // the ones git tracks don't count
  return files && `git ignores ${files.split("\n").map((f) => `${at}/${f}`).join(", ")}: other clones won't have ${files.includes("\n") ? "them" : "it"}. Fix: in ${at}/.gitignore, add ${files.split("\n").map((f) => `\`!${f.replace(/^lib\/.*/, "lib/")}\``).join(" and ")}`;
}

/** Can a shell in `cwd` find the program a command line starts with? */
function commandFound(line, cwd) {
  const cmd = String(line).trim().split(/\s+/)[0];
  return /[\\/]/.test(cmd) ? existsSync(path.resolve(cwd, cmd)) : which(cmd) !== null;
}

function linkAgents(root) {
  const line = `\n## QA\nFor QA ("start QA", "QA this branch"), read and follow \`qagaze/AGENTS.md\`.\n`;
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const p = path.join(root, name);
    if (name === "CLAUDE.md" && !existsSync(p)) continue;
    if (existsSync(p) && readFileSync(p, "utf8").includes("qagaze/AGENTS.md")) continue;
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
  if (args.help) return console.log(`qagaze update\n\nRefresh the files QAGaze owns: ${MANAGED.join(", ")}\nand add the knowledge/ files this version expects (never overwriting), and .env.qa and reports/ to this\nclone's .git/info/exclude. Your flows, scripts and config stay as they are.`), 0;
  const qaDir = findQaDir();
  const old = readQaVersion(qaDir) ?? "?";
  if (newerThanCli(old))
    throw new UsageError(`${QA_DIR_NAME}/ is from QAGaze ${old}, newer than this CLI (${PKG.version}): run \`qagaze upgrade\` instead. To take the folder back to ${PKG.version} for everyone, delete ${QA_DIR_NAME}/${VERSION_FILE} and update again`);
  for (const rel of MANAGED) {
    const src = rel === "lib/qa.mjs" ? RUNTIME : path.join(TEMPLATE_DIR, rel);
    mkdirSync(path.dirname(path.join(qaDir, rel)), { recursive: true });
    copyFileSync(src, path.join(qaDir, rel));
    console.log(`  ↻ ${rel}`);
  }
  for (const rel of ensureKnowledge(qaDir, TEMPLATE_DIR)) console.log(`  + ${rel}`);
  excludeLocal(qaDir);
  writeQaVersion(qaDir, PKG.version);
  console.log(`${c.green("✓")} QAGaze ${old} → ${PKG.version}`);
  return 0;
}

// ---------------------------------------------------------------- upgrade

export async function cmdUpgrade(argv) {
  const args = parseArgs(argv, { help: "bool" });
  if (args.help) return console.log("qagaze upgrade\n\nUpdate the installed tool (git pull and npm install in its folder) and the agent skill where it's\ninstalled. It touches no repo: run `qagaze update` yourself in each one afterwards."), 0;
  if (!existsSync(path.join(PKG_ROOT, ".git"))) {
    console.log("this copy wasn't installed with install.sh; with npx you always get the latest version");
    return 0;
  }
  try {
    execFileSync("git", ["-C", PKG_ROOT, "pull", "--ff-only"], { stdio: "inherit" });
  } catch {
    console.error(c.red(`qagaze: git pull failed in ${PKG_ROOT} (git's message is above); nothing was upgraded`));
    return 1;
  }
  // The CLI runs flows with Playwright, a dependency: keep it in step with package.json.
  try {
    execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: PKG_ROOT, stdio: "inherit" });
  } catch {
    console.error(c.yellow(`npm install failed in ${PKG_ROOT}; run it there yourself, then \`qagaze doctor\``));
  }
  // The skill was copied into the agents' folders: refresh those copies, with the new CLI. Never add one.
  const agents = Object.keys(SKILL_HOMES).filter((a) => existsSync(path.join(SKILL_HOMES[a], path.basename(SKILL_DIR))));
  try {
    if (agents.length) execFileSync(process.execPath, [path.join(PKG_ROOT, "bin", "qagaze.mjs"), "install-skill", "--agent", agents.join(",")], { stdio: "inherit" });
  } catch {
    console.error(c.yellow("the agent skill wasn't refreshed; run `qagaze install-skill`"));
  }
  // A new Playwright wants its own Chromium.
  try {
    await resolveBrowser({ browser: {} });
  } catch (e) {
    console.error(c.yellow(e.message));
  }
  const v = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;
  console.log(`${c.green("✓")} qagaze ${v} in ${PKG_ROOT}; run \`qagaze update\` in each repo to refresh ${MANAGED.join(", ")}`);
  return 0;
}

// ---------------------------------------------------------------- new

export function cmdNew(argv) {
  const args = parseArgs(argv, { title: "string", help: "bool" }, { max: 1, hint: () => 'quote a title with spaces: --title "…"' });
  const id = args._[0];
  if (args.help || !id) return console.log("qagaze new <id> [--title \"…\"]\n\nCreate qagaze/flows/<id>.md from the template."), args.help ? 0 : 2;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new UsageError("flow id: lowercase letters, digits and dashes");
  const qaDir = findQaDir();
  const dst = path.join(qaDir, "flows", `${id}.md`);
  if (existsSync(dst)) throw new UsageError(`${path.relative(process.cwd(), dst)} already exists`);
  const own = path.join(qaDir, "flows", "_template.md"); // someone may have tidied it away
  const tpl = readText(existsSync(own) ? own : path.join(TEMPLATE_DIR, "flows", "_template.md"));
  mkdirSync(path.dirname(dst), { recursive: true }); // git keeps no empty folders
  writeFileSync(dst, tpl.replace(/^id: .*$/m, `id: ${id}`).replace(/^title: .*$/m, () => `title: ${args.title ?? id.replace(/-/g, " ")}`));
  console.log(`${c.green("✓")} ${path.relative(process.cwd(), dst)}`);
  return 0;
}

// ---------------------------------------------------------------- flows / stamp

/** `qagaze flows --disable <ids> [--reason]` / `--enable <ids>`: qa.config.json "disabled". */
function toggleFlows(args) {
  const qaDir = findQaDir();
  const flows = listFlows(qaDir);
  const ids = new Set(flows.map((f) => f.id));
  const unknown = [...(args.disable ?? []), ...(args.enable ?? [])].filter((id) => !ids.has(id));
  if (unknown.length) throw new UsageError(`unknown flow id(s): ${unknown.join(", ")}`);
  const cfgPath = path.join(qaDir, "qa.config.json");
  const config = loadConfig(qaDir); // a broken config is a usage error, not overwritten
  const disabled = { ...config.disabled };
  // The reason is committed with the config.
  const reason = scrubText(args.reason ?? "", secretValues(parseEnvFile(path.join(qaDir, ".env.qa")), config, { env: process.env, flows })).text;
  const cfg = JSON.parse(readText(cfgPath));
  for (const id of args.disable ?? []) disabled[id] = reason;
  for (const id of args.enable ?? []) delete disabled[id];
  if (Object.keys(disabled).length) cfg.disabled = disabled;
  else delete cfg.disabled;
  writeFileSafe(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  for (const id of args.disable ?? []) console.log(`${c.yellow("off")} ${id}${reason ? `: ${reason}` : ""}`);
  for (const id of args.enable ?? []) console.log(`${c.green("on")}  ${id}`);
  return 0;
}

export async function cmdFlows(argv) {
  const args = parseArgs(argv, { json: "bool", disable: "list", enable: "list", reason: "string", help: "bool" }, { hint: () => "separate ids with commas: --disable <id>,<id>" });
  if (!args.help && (args.disable || args.enable)) return toggleFlows(args);
  if (args.reason !== undefined && !args.help) throw new UsageError("--reason goes with --disable <ids>");
  if (args.help) return console.log(`qagaze flows [--json] · qagaze flows --disable <ids> [--reason "..."] · qagaze flows --enable <ids>\n\n--disable / --enable switch flows off and on for QA runs (qa.config.json "disabled"); building one with\n\`run --only <id>\` still works.\n\nList flows in run order (\`after\`, ties by id) with their script state: ok, missing-script, stale,\nunstamped, drift (the script's steps no longer match the spec's numbered steps), edited (the script was\nchanged since its stamp), broken (Node can't parse the script; the line is named), no-spec; then what the flow does to data (\`data:\` read, write or setup; write\nwhen it doesn't say), plus after, restart and timeout when set.`), 0;
  const qaDir = findQaDir();
  const listed = listFlows(qaDir);
  const broken = await syntaxErrors(listed);
  const flows = orderFlows(listed).map((f) => (broken.has(f.id) ? { ...f, state: "broken" } : f));
  const disabled = loadConfig(qaDir).disabled;
  const rel = (p) => p && path.relative(qaDir, p);
  if (args.json) return console.log(JSON.stringify(flows.map(({ id, title, tags, requires, after, data, restart, timeout, state, drift, spec, script }) => ({ id, title, tags, requires, after, restart, timeout, state, drift, syntaxError: broken.get(id) ?? null, data: data ?? null, disabled: switchedOff(disabled, id) ?? null, spec: rel(spec), script: rel(script) })), null, 2)), 0;
  if (!flows.length) return console.log("no flows yet: add qagaze/flows/<id>.md (qagaze new <id>)"), 0;
  const tone = { ok: c.green, "missing-script": c.red, broken: c.red, stale: c.yellow, unstamped: c.yellow, drift: c.yellow, edited: c.yellow, "no-spec": c.dim };
  const w = Math.max(...flows.map((f) => f.id.length));
  for (const f of flows) {
    const run = [f.after.length && `after ${f.after.join(", ")}`, f.restart && `restart ${f.restart}`, f.timeout && `timeout ${f.timeout}`].filter(Boolean).join(" · ");
    const why = switchedOff(disabled, f.id);
    const off = why !== undefined ? c.yellow(` [disabled${why && `: ${why}`}]`) : "";
    console.log(`${f.id.padEnd(w)}  ${(tone[f.state] ?? String)(f.state.padEnd(14))} ${flowData(f).padEnd(5)}  ${c.dim(f.title)}${off}${f.tags.length ? c.dim(`  [${f.tags.join(", ")}]`) : ""}${run ? `  ${run}` : ""}`);
    for (const p of { drift: f.drift, broken: [broken.get(f.id)] }[f.state] ?? []) console.log(c.dim(`${" ".repeat(w)}    - ${p}`));
  }
  const todo = flows.filter((f) => f.state !== "ok" && f.state !== "no-spec");
  if (todo.length) console.log(c.dim(`\n${todo.length} flow(s) need a script written or refreshed; then run \`qagaze stamp <id>\``));
  return 0;
}

export async function cmdStamp(argv) {
  const args = parseArgs(argv, { all: "bool", help: "bool" }, { max: Infinity });
  if (args.help || (!args.all && !args._.length))
    return console.log(`qagaze stamp <id…> | --all

Mark scripts as written from the current version of their flow spec, and as they are now: one edited
later is \`edited\`, and QA runs skip it until it's stamped again. Refuses (exit 1, listing why) when
the script doesn't follow the spec's numbered steps: every spec step "N." must be exactly one
step("N. …") in the script, in the spec's order; helper steps start with "setup:" or "0.". Also refuses
a script Node can't parse.`), args.help ? 0 : 2;
  const qaDir = findQaDir();
  const flows = listFlows(qaDir);
  const pick = args.all ? flows.filter((f) => f.script) : args._.map((id) => flows.find((f) => f.id === id) ?? (() => { throw new UsageError(`unknown flow ${id}`); })());
  const broken = await syntaxErrors(pick);
  let refused = 0;
  for (const f of pick) {
    const why = idProblem(f) ?? broken.get(f.id);
    if (why) {
      refused++;
      console.error(`${c.red("✗")} ${f.id}: not stamped: ${why}`);
      continue;
    }
    if (f.script && f.drift.length) {
      refused++;
      console.error(`${c.red("✗")} ${f.id}: not stamped: scripts/${path.basename(f.script)} doesn't follow flows/${path.basename(f.spec)} step by step`);
      for (const p of f.drift) console.error(`    - ${p}`);
      continue;
    }
    stampScript(f);
    console.log(`${c.green("✓")} stamped ${f.id} (scripts/${path.basename(f.script)})`);
  }
  if (refused && pick.some((f) => f.drift.length))
    console.error(`\nOne step() per numbered spec step, titled with its number ("3. …") and in the spec's order; sub-checks go
inside it. Helper steps the spec doesn't describe start with "setup:" or "0.". Fix the script, then stamp again.`);
  return refused ? 1 : 0;
}

// ---------------------------------------------------------------- doctor

export async function cmdDoctor(argv) {
  const args = parseArgs(argv, { url: "string", help: "bool" });
  if (args.help) return console.log("qagaze doctor [--url <base>]\n\nCheck Node, Playwright, a Chromium browser, the config, .env.qa key names (never values), the app and the flows.\n--url <base>  check the app running at this URL instead of app.baseUrl (as for `qagaze run --url`)"), 0;
  let bad = 0;
  const ok = (m) => console.log(`${c.green("✓")} ${m}`);
  const warn = (m) => console.log(`${c.yellow("!")} ${m}`);
  const fail = (m) => (bad++, console.log(`${c.red("✗")} ${m}`));

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  nodeMajor >= 20 ? ok(`node ${process.versions.node}`) : fail(`node ${process.versions.node}: need >= 20`);
  const pw = playwrightVersion();
  pw ? ok(`playwright ${pw}`) : fail(`Playwright doesn't resolve from ${PKG_ROOT}. Fix: npm install --omit=dev --prefix ${JSON.stringify(PKG_ROOT)}`);

  const qaDir = findQaDir(process.cwd(), { required: false });
  let config;
  let configError;
  try {
    if (qaDir) config = withUrl(loadConfig(qaDir), args.url);
  } catch (e) {
    configError = e.message;
  }
  // Before the repo's own checks: a new machine without qagaze/ yet gets the command that installs a browser.
  try {
    const browser = await resolveBrowser(config ?? { browser: {} });
    ok(`browser ${browser.path ?? (await playwrightChromium())} (${browser.from})`);
  } catch (e) {
    fail(e.message);
  }
  if (!config) {
    fail(configError ?? "no qagaze/ in this repo: run `qagaze init`");
    return 1;
  }
  ok(`config ${path.relative(process.cwd(), path.join(qaDir, "qa.config.json"))}`);
  if (config.cli && !commandFound(config.cli, path.dirname(qaDir))) warn(`"cli" in qa.config.json is \`${config.cli}\`, which isn't on your PATH: agents run that command (install QAGaze, or set it to \`npx -y github:sudipnext/qagaze\`)`);

  const old = versionProblem(qaDir);
  if (!existsSync(path.join(qaDir, "lib", "qa.mjs"))) fail("qagaze/lib/qa.mjs is missing, and every flow script imports it: run `qagaze update`");
  else old ? warn(old) : ok(`runtime lib ${PKG.version}`);
  const ignored = ignoredByMistake(qaDir);
  if (ignored) warn(ignored);

  const envPath = path.join(qaDir, ".env.qa");
  const env = parseEnvFile(envPath);
  if (!existsSync(envPath)) warn(".env.qa missing: create qagaze/.env.qa and copy into it the variables the tests need from your app's env file, keeping their names (fine if no flow needs secrets)");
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
  const ex = localExcludes(qaDir);
  const ignoredBy = git(["check-ignore", "-v", ".env.qa"], qaDir); // "<file>:<line>:<pattern>	<path>"; a .gitignore comes before info/exclude
  if (ex && !ignoredBy) fail("qagaze/.env.qa is NOT gitignored");
  else if (ex && /info\/exclude:\d/.test(ignoredBy)) fail("qagaze/.env.qa is NOT gitignored for the others: qagaze/.gitignore doesn't list it, only this clone's .git/info/exclude does");
  if (ex?.missing.length) warn(`only qagaze/.gitignore keeps ${ex.missing.join(" and ")} out of git: on a branch without qagaze/, \`git add -A\` commits them. Fix: \`qagaze update\` (adds them to this clone's .git/info/exclude)`);

  const flowErrors = [];
  const check = (fn) => {
    try {
      return fn();
    } catch (e) {
      flowErrors.push(e.message);
    }
  };
  const listed = listFlows(qaDir);
  const flows = check(() => orderFlows(listed)) ?? listed;
  const left = leftOutFlows(flows, { config, mode: config.mode, envFile: env });
  for (const f of flows) if (f.restart === "before" && !left.has(f.id)) check(() => restartPlan(config, f.id));
  ok(`mode ${config.mode}: ${MODE_TEXT[config.mode]}`);
  const risky = modeWarning(config.mode, config.app.baseUrl, flows.filter((f) => !left.has(f.id)));
  if (risky) warn(risky);
  const health = await appHealth(config.app);
  const unknown = unknownCommand(config.app, qaDir);
  if (health.up) ok(`app is up at ${config.app.baseUrl}`);
  else if (config.app.start && (await listening(health.url))) fail(`app not up at ${health.problem}, but something uses that port already: \`${config.app.start}\` will probably fail beside it. Stop what runs there; if it's the app, wait until it's ready or set app.healthPath`);
  else if (unknown) fail(`app not up at ${health.problem}, and \`qagaze run\` can't start it with \`${config.app.start}\`: the shell finds no \`${unknown}\``);
  else if (config.app.start) warn(`app not up at ${health.problem}; \`qagaze run\` will start it with: ${config.app.start}`);
  else if (config.urlOverride) fail(`app not up at ${health.problem} (--url): is it running, and can this machine reach it?`);
  else fail(`app not up at ${health.problem} and qa.config.json has no app.start: start it yourself and pass --url <its URL>, or set app.start`);
  if (health.warning) warn(health.warning);
  try {
    checkAppCwd(config, qaDir);
  } catch (e) {
    fail(e.message);
  }

  if (!flows.length) warn("no flows yet: add qagaze/flows/<id>.md");
  flowErrors.forEach(fail);
  const broken = await syntaxErrors(flows);
  for (const f of flows) {
    const out = left.get(f.id);
    if (broken.has(f.id) && (!out || out.kind === "unbuilt")) (out ? warn : fail)(`flow ${f.id}: ${broken.get(f.id)}`);
    else if (!out) ok(`flow ${f.id}`);
    else if (out.kind !== "unbuilt") warn(`flow ${f.id}: runs skip it: ${out.why}`);
    else if (f.state === "missing-script") warn(`flow ${f.id}: no script yet (scripts/${f.id}${SCRIPT_EXT})`);
    else if (f.state === "drift") warn(`flow ${f.id}: script drift (its steps don't match the spec's: \`qagaze flows\` lists why)`);
    else if (f.state === "edited") warn(`flow ${f.id}: script edited since its stamp: check that it still does what the spec says, then \`qagaze stamp ${shq(f.id)}\``);
    else warn(`flow ${f.id}: script ${f.state}`);
    const missing = missingEnv(f, env);
    if (missing.length && out?.kind !== "env") warn(`flow ${f.id}: no value for ${missing.join(", ")} (.env.qa or the shell): it will skip`);
  }
  console.log(bad ? c.red(`\nQAGaze: ${bad} problem(s)`) : c.green("\nQAGaze: ready"));
  return bad ? 1 : 0;
}

/** Does anything take connections at this URL's port? */
const listening = (url) =>
  new Promise((resolve) => {
    const { hostname, port, protocol } = new URL(url);
    const s = net.connect({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port) || (protocol === "https:" ? 443 : 80), timeout: 3000 });
    const end = (yes) => () => (s.destroy(), resolve(yes));
    s.on("connect", end(true)).on("error", end(false)).on("timeout", end(false));
  });

/** The first word of app.start when the shell that runs it knows no such program or builtin, else null. Only a plain word is looked at, not `PORT=1 npm start`. */
function unknownCommand({ start, cwd }, qaDir) {
  const word = start.trim().split(/\s+/)[0];
  if (process.platform === "win32" || !/^[\w./+-]+$/.test(word)) return null;
  return spawnSync("/bin/sh", ["-c", 'command -v "$0"', word], { cwd: path.resolve(qaDir, cwd) }).status ? word : null;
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
    return console.log(`qagaze install-skill [--agent claude,codex,hermes,agents] [--project]

Copy the QAGaze skill into each agent's skills folder (default: every agent whose folder exists).
--project  install into ./.claude/skills and ./.agents/skills of the current repo instead`), 0;
  const targets = args.project
    ? [path.join(process.cwd(), ".claude", "skills"), path.join(process.cwd(), ".agents", "skills")]
    : (args.agent?.length ? args.agent : Object.keys(SKILL_HOMES).filter((a) => existsSync(path.dirname(SKILL_HOMES[a])))).map((a) => {
        if (!SKILL_HOMES[a]) throw new UsageError(`unknown agent ${a} (claude, codex, hermes, agents)`);
        return SKILL_HOMES[a];
      });
  if (!targets.length) throw new UsageError("no agent folders found (~/.claude, ~/.codex, ~/.hermes, ~/.agents); pass --agent");
  let failed = 0;
  for (const t of targets) {
    const dst = path.join(t, path.basename(SKILL_DIR));
    try {
      mkdirSync(dst, { recursive: true });
      const real = realpathSync(dst); // may be a link: into someone's dotfiles, or to this very folder
      if (real !== realpathSync(SKILL_DIR)) cpSync(SKILL_DIR, real, { recursive: true });
      console.log(`${c.green("✓")} ${dst}`);
    } catch (e) {
      failed++; // the other agents still get it
      console.error(`${c.red("✗")} ${dst}: ${e.message}`);
    }
  }
  return failed ? 1 : 0;
}
