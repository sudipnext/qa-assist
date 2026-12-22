// init / update / new / flows / stamp / doctor / install-skill
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isUp, restartPlan } from "./app.mjs";
import { K6_EXT, LEGACY_K6_REASON, legacyK6Hint, listFlows, orderFlows, SCRIPT_EXT, stampScript } from "./flows.mjs";
import { ensureKnowledge, migrateNotes } from "./recall.mjs";
import { playwrightChromium, playwrightVersion, resolveBrowser } from "./run.mjs";
import { flowData, MODE_TEXT, modeBlocker, modeWarning } from "./modes.mjs";
import { c, displayCheck, findQaDir, git, loadConfig, locateQaDir, MIGRATE_HINT, OLD_QA_DIR_NAME, parseArgs, parseEnvFile, PKG, PKG_ROOT, QA_DIR_NAME, readQaVersion, resolveHeaded, SECRET_KEY_RE, UsageError, withUrl, writeQaVersion } from "./util.mjs";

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

Creates <repo>/qagaze/ (config, agent instructions, flow runtime, flow template).
--force        overwrite existing files
--link-agents  add a one-line pointer to qagaze/AGENTS.md in the repo's AGENTS.md / CLAUDE.md`), 0;
  const root = path.resolve(args.dir ?? git(["rev-parse", "--show-toplevel"], process.cwd()) ?? process.cwd());
  const qaDir = path.join(root, QA_DIR_NAME);
  if (!existsSync(qaDir) && existsSync(path.join(root, OLD_QA_DIR_NAME))) throw new UsageError(`${OLD_QA_DIR_NAME}/ is already here (the QA folder's old name): ${MIGRATE_HINT}`);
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
  writeQaVersion(qaDir, PKG.version);
  // Record how the agent should call the CLI: the installed launcher sets QA_ASSIST_CLI=qagaze.
  const cfgPath = path.join(qaDir, "qa.config.json");
  if (process.env.QA_ASSIST_CLI && created.includes("qa.config.json")) {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.cli = process.env.QA_ASSIST_CLI;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  }

  console.log(`${c.green("✓")} ${path.relative(process.cwd(), qaDir) || "."}/  (QAGaze ${PKG.version})`);
  for (const f of created) console.log(`  + ${f}`);
  if (migrated) console.log(`  ${migrated}`);
  if (kept.length) console.log(c.dim(`  kept ${kept.length} existing file(s); use --force to overwrite (knowledge/ is never overwritten)`));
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
  if (args.help) return console.log(`qagaze update\n\nRefresh the files QAGaze owns: ${MANAGED.join(", ")}\nRemoves lib/qa.js, the k6 runtime of QAGaze < 0.6.\nAdd the knowledge/ files this version expects (never overwriting); NOTES.md moves to knowledge/lessons.md.\nMoves ${OLD_QA_DIR_NAME}/ (the folder's name before 0.6) to ${QA_DIR_NAME}/: git mv inside a git repo, a plain rename\notherwise; refuses when both exist.`), 0;
  const found = locateQaDir();
  if (!found) findQaDir(); // throws: no QA folder
  const root = path.dirname(found.qaDir);
  const [oldDir, newDir] = [path.join(root, OLD_QA_DIR_NAME), path.join(root, QA_DIR_NAME)];
  if (existsSync(oldDir) && existsSync(newDir))
    throw new UsageError(`both ${OLD_QA_DIR_NAME}/ and ${QA_DIR_NAME}/ are in ${root}: move what you still need from ${OLD_QA_DIR_NAME}/ into ${QA_DIR_NAME}/, delete ${OLD_QA_DIR_NAME}/, then run \`qagaze update\` again`);
  const qaDir = found.legacy ? moveLegacyFolder(root) : found.qaDir;
  const old = readQaVersion(qaDir) ?? "?";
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
  writeQaVersion(qaDir, PKG.version);
  console.log(`${c.green("✓")} QAGaze ${old} → ${PKG.version}`);
  const legacy = listFlows(qaDir).filter((f) => f.state === "legacy-k6");
  if (legacy.length) console.log(c.yellow(`\n${legacy.length} flow(s) still have only a k6 script (${legacy.map((f) => f.id).join(", ")}): QA runs skip them until they're rebuilt as scripts/<id>${SCRIPT_EXT} ("build scripts")`));
  return 0;
}

/**
 * Move <root>/qa-assist (the QA folder before QAGaze 0.6) to <root>/qagaze: `git mv` when git tracks it, so the
 * history follows; a plain rename otherwise (ignored files such as .env.qa and reports/ move along either way).
 * Then the pointers to the old name: the repo's AGENTS.md / CLAUDE.md line and the config's `cli`. Returns the new dir.
 */
function moveLegacyFolder(root) {
  const [oldDir, newDir] = [path.join(root, OLD_QA_DIR_NAME), path.join(root, QA_DIR_NAME)];
  let how = "renamed";
  if (git(["ls-files", "--", OLD_QA_DIR_NAME], root)) {
    try {
      execFileSync("git", ["mv", OLD_QA_DIR_NAME, QA_DIR_NAME], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      how = "git mv: commit the move";
    } catch (e) {
      console.log(c.yellow(`  ! git mv failed (${String(e.stderr ?? e.message).trim().split("\n")[0]}); renaming instead`));
    }
  }
  if (existsSync(oldDir) && !existsSync(newDir)) renameSync(oldDir, newDir);
  console.log(`  → ${OLD_QA_DIR_NAME}/ → ${QA_DIR_NAME}/ (${how})`);
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const p = path.join(root, name);
    const text = existsSync(p) ? readFileSync(p, "utf8") : "";
    if (!text.includes(`${OLD_QA_DIR_NAME}/AGENTS.md`)) continue;
    writeFileSync(p, text.replaceAll(`${OLD_QA_DIR_NAME}/AGENTS.md`, `${QA_DIR_NAME}/AGENTS.md`));
    console.log(`  → ${name}: points at ${QA_DIR_NAME}/AGENTS.md`);
  }
  // `cli` as init or the template wrote it; anything the user set themselves is left alone.
  const cfgPath = path.join(newDir, "qa.config.json");
  const cfgText = readFileSync(cfgPath, "utf8");
  const renamed = { [OLD_QA_DIR_NAME]: QA_DIR_NAME, [`npx -y github:sudipnext/${OLD_QA_DIR_NAME}`]: `npx -y github:sudipnext/${QA_DIR_NAME}` };
  const next = cfgText.replace(/("cli"\s*:\s*)("(?:[^"\\]|\\.)*")/, (m, key, value) => (renamed[JSON.parse(value)] ? `${key}${JSON.stringify(renamed[JSON.parse(value)])}` : m));
  if (next !== cfgText) {
    writeFileSync(cfgPath, next);
    console.log(`  → qa.config.json cli: ${JSON.parse(next).cli}`);
  }
  return newDir;
}

// ---------------------------------------------------------------- upgrade

export function cmdUpgrade(argv) {
  const args = parseArgs(argv, { help: "bool" });
  if (args.help) return console.log("qagaze upgrade\n\nUpdate the installed tool (git pull in its folder), then run `qagaze update` in each repo."), 0;
  if (!existsSync(path.join(PKG_ROOT, ".git"))) {
    console.log("this copy wasn't installed with install.sh; with npx you always get the latest version");
    return 0;
  }
  execFileSync("git", ["-C", PKG_ROOT, "pull", "--ff-only"], { stdio: "inherit" });
  // The CLI runs flows with Playwright, a dependency: keep it in step with package.json.
  try {
    execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: PKG_ROOT, stdio: "inherit" });
  } catch {
    console.error(c.yellow(`npm install failed in ${PKG_ROOT}; run it there yourself, then \`qagaze doctor\``));
  }
  const v = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;
  console.log(`${c.green("✓")} qagaze ${v} in ${PKG_ROOT}; run \`qagaze update\` in each repo to refresh ${MANAGED.join(", ")}`);
  return 0;
}

// ---------------------------------------------------------------- new

export function cmdNew(argv) {
  const args = parseArgs(argv, { title: "string", help: "bool" });
  const id = args._[0];
  if (args.help || !id) return console.log("qagaze new <id> [--title \"…\"]\n\nCreate qagaze/flows/<id>.md from the template."), args.help ? 0 : 2;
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

/** `qagaze flows --disable <ids> [--reason]` / `--enable <ids>`: qa.config.json "disabled". */
function toggleFlows(args) {
  const qaDir = findQaDir();
  const ids = new Set(listFlows(qaDir).map((f) => f.id));
  const unknown = [...(args.disable ?? []), ...(args.enable ?? [])].filter((id) => !ids.has(id));
  if (unknown.length) throw new UsageError(`unknown flow id(s): ${unknown.join(", ")}`);
  const cfgPath = path.join(qaDir, "qa.config.json");
  const disabled = { ...loadConfig(qaDir).disabled }; // a broken config is a usage error, not overwritten
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  for (const id of args.disable ?? []) disabled[id] = args.reason ?? "";
  for (const id of args.enable ?? []) delete disabled[id];
  if (Object.keys(disabled).length) cfg.disabled = disabled;
  else delete cfg.disabled;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  for (const id of args.disable ?? []) console.log(`${c.yellow("off")} ${id}${args.reason ? `: ${args.reason}` : ""}`);
  for (const id of args.enable ?? []) console.log(`${c.green("on")}  ${id}`);
  return 0;
}

export function cmdFlows(argv) {
  const args = parseArgs(argv, { json: "bool", disable: "list", enable: "list", reason: "string", help: "bool" });
  if (!args.help && (args.disable || args.enable)) return toggleFlows(args);
  if (args.reason !== undefined && !args.help) throw new UsageError("--reason goes with --disable <ids>");
  if (args.help) return console.log(`qagaze flows [--json] · qagaze flows --disable <ids> [--reason "..."] · qagaze flows --enable <ids>\n\n--disable / --enable switch flows off and on for QA runs (qa.config.json "disabled"); building one with\n\`run --only <id>\` still works.\n\nList flows in run order (\`after\`, ties by id) with their script state: ok, missing-script, stale,\nunstamped, drift (the script's steps no longer match the spec's numbered steps), no-spec,\nlegacy-k6 (only a scripts/<id>${K6_EXT} from QAGaze < 0.6: QA runs skip it until it's rebuilt as\nscripts/<id>${SCRIPT_EXT}); then what the flow does to data (\`data:\` read, write or setup; write when it
doesn't say), plus after, restart and timeout when set. When both files exist, the\n${SCRIPT_EXT} script is used and the ${K6_EXT} one is ignored.`), 0;
  const qaDir = findQaDir();
  const flows = orderFlows(listFlows(qaDir));
  const disabled = loadConfig(qaDir).disabled;
  const rel = (p) => p && path.relative(qaDir, p);
  if (args.json) return console.log(JSON.stringify(flows.map(({ id, title, tags, requires, after, data, restart, timeout, state, drift, spec, script, k6Script, ignoredK6 }) => ({ id, title, tags, requires, after, restart, timeout, state, drift, data: data ?? null, disabled: disabled[id] ?? null, spec: rel(spec), script: rel(script), k6Script: rel(k6Script) ?? null, ignoredK6: rel(ignoredK6) ?? null })), null, 2)), 0;
  if (!flows.length) return console.log("no flows yet: add qagaze/flows/<id>.md (qagaze new <id>)"), 0;
  const tone = { ok: c.green, "missing-script": c.red, stale: c.yellow, unstamped: c.yellow, drift: c.yellow, "no-spec": c.dim, "legacy-k6": c.yellow };
  const w = Math.max(...flows.map((f) => f.id.length));
  for (const f of flows) {
    const run = [f.after.length && `after ${f.after.join(", ")}`, f.restart && `restart ${f.restart}`, f.timeout && `timeout ${f.timeout}`].filter(Boolean).join(" · ");
    const off = disabled[f.id] !== undefined ? c.yellow(` [disabled${disabled[f.id] ? `: ${disabled[f.id]}` : ""}]`) : "";
    console.log(`${f.id.padEnd(w)}  ${(tone[f.state] ?? String)(f.state.padEnd(14))} ${flowData(f).padEnd(5)}  ${c.dim(f.title)}${off}${f.tags.length ? c.dim(`  [${f.tags.join(", ")}]`) : ""}${run ? `  ${run}` : ""}`);
    if (f.state === "drift") for (const p of f.drift) console.log(c.dim(`${" ".repeat(w)}    - ${p}`));
    if (f.state === "legacy-k6") console.log(c.dim(`${" ".repeat(w)}    - ${LEGACY_K6_REASON}: QA runs skip it`));
    if (f.ignoredK6) console.log(c.dim(`${" ".repeat(w)}    - ${rel(f.ignoredK6)} ignored: ${rel(f.script)} is used; delete the k6 file`));
  }
  const todo = flows.filter((f) => f.state !== "ok" && f.state !== "no-spec");
  if (todo.length) console.log(c.dim(`\n${todo.length} flow(s) need a script written or refreshed; then run \`qagaze stamp <id>\``));
  return 0;
}

export function cmdStamp(argv) {
  const args = parseArgs(argv, { all: "bool", help: "bool" });
  if (args.help || (!args.all && !args._.length))
    return console.log(`qagaze stamp <id…> | --all

Mark scripts as written from the current version of their flow spec. Refuses (exit 1, listing why) when
the script doesn't follow the spec's numbered steps: every spec step "N." must be exactly one
step("N. …") in the script, in the spec's order; helper steps start with "setup:" or "0.". Works on
scripts/<id>${SCRIPT_EXT} only: a k6 script from QAGaze < 0.6 (scripts/<id>${K6_EXT}) is refused with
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
  if (!qaDir) {
    fail("no qagaze/ in this repo: run `qagaze init`");
    return 1;
  }
  let config;
  try {
    config = withUrl(loadConfig(qaDir), args.url);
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

  if (existsSync(path.join(path.dirname(qaDir), OLD_QA_DIR_NAME))) warn(`${OLD_QA_DIR_NAME}/ (the old name) is still next to ${QA_DIR_NAME}/: QAGaze uses ${QA_DIR_NAME}/; move what you need over and delete ${OLD_QA_DIR_NAME}/`);
  const ver = readQaVersion(qaDir);
  ver === PKG.version ? ok(`runtime lib ${ver}`) : warn(`qagaze/lib is from ${ver ?? "an unknown version"}, CLI is ${PKG.version}: run \`qagaze update\``);
  if (!existsSync(path.join(qaDir, "lib", "qa.mjs"))) warn("qagaze/lib/qa.mjs is missing (flow scripts import it): run `qagaze update`");
  if (existsSync(path.join(qaDir, "lib", "qa.js"))) warn("qagaze/lib/qa.js is the k6 runtime from QAGaze < 0.6: run `qagaze update` (it removes it)");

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
  const ignored = git(["check-ignore", "-q", envPath], qaDir) !== null;
  if (git(["rev-parse", "--is-inside-work-tree"], qaDir) === "true" && !ignored) fail("qagaze/.env.qa is NOT gitignored");

  ok(`mode ${config.mode}: ${MODE_TEXT[config.mode]}`);
  const risky = modeWarning(config.mode, config.app.baseUrl);
  if (risky) warn(risky);
  const up = await isUp(config.app.baseUrl, config.app.healthPath);
  if (up) ok(`app is up at ${config.app.baseUrl}`);
  else if (config.app.start) warn(`app not up at ${config.app.baseUrl}; \`qagaze run\` will start it with: ${config.app.start}`);
  else if (config.urlOverride) fail(`app not up at ${config.app.baseUrl} (--url): is it running, and can this machine reach it?`);
  else fail(`app not up at ${config.app.baseUrl} and qa.config.json has no app.start: start it yourself and pass --url <its URL>, or set app.start`);

  const flows = listFlows(qaDir);
  if (!flows.length) warn("no flows yet: add qagaze/flows/<id>.md");
  try {
    orderFlows(flows);
    // With --url QAGaze can't restart the app: `run --url` skips those flows (said below).
    if (!config.urlOverride) for (const f of flows) if (f.restart === "before") restartPlan(config, f.id);
  } catch (e) {
    fail(e.message);
  }
  for (const f of flows) {
    const missing = f.requires.filter((k) => !env[k] && !process.env[k]);
    const off = config.disabled[f.id];
    const leftOut = off !== undefined ? `switched off${off ? `: ${off}` : ""} (qagaze flows --enable ${f.id})` : modeBlocker(config.mode, f) ?? (config.urlOverride && f.restart === "before" ? "restart: before, which QAGaze can't do with --url" : null);
    if (f.state === "ok" && leftOut) warn(`flow ${f.id}: runs skip it: ${leftOut}`);
    else if (f.state === "ok" && !missing.length) ok(`flow ${f.id}`);
    else if (f.state === "missing-script") warn(`flow ${f.id}: no script yet (scripts/${f.id}${SCRIPT_EXT})`);
    else if (f.state === "drift") warn(`flow ${f.id}: script drift (its steps don't match the spec's: \`qagaze flows\` lists why)`);
    else if (f.state === "legacy-k6") warn(`flow ${f.id}: ${LEGACY_K6_REASON} (QA runs skip it): ${legacyK6Hint(f.id)}`);
    else if (f.state !== "ok") warn(`flow ${f.id}: script ${f.state}`);
    if (f.ignoredK6) warn(`flow ${f.id}: scripts/${path.basename(f.ignoredK6)} is ignored (scripts/${path.basename(f.script)} is used); delete it`);
    if (missing.length) warn(`flow ${f.id}: needs ${missing.join(", ")} in .env.qa (it will skip)`);
  }
  console.log(bad ? c.red(`\nQAGaze: ${bad} problem(s)`) : c.green("\nQAGaze: ready"));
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
  for (const t of targets) {
    const dst = path.join(t, path.basename(SKILL_DIR));
    mkdirSync(dst, { recursive: true });
    cpSync(SKILL_DIR, dst, { recursive: true });
    console.log(`${c.green("✓")} ${dst}`);
    // The skill was `qa-assist` before 0.6: drop that copy so the agent doesn't see two. Only ours (by its name).
    const old = path.join(t, OLD_QA_DIR_NAME);
    const oldSkill = path.join(old, "SKILL.md");
    if (existsSync(oldSkill) && /^name:\s*["']?qa-assist["']?\s*$/m.test(readFileSync(oldSkill, "utf8"))) {
      rmSync(old, { recursive: true, force: true });
      console.log(`  removed ${old} (the skill's old name)`);
    }
  }
  return 0;
}
