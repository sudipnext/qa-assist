// Setting up and keeping up a repo: init, update, stamp, doctor, install-skill, the package's command,
// and runs where nothing is built. None of these launch a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFile, spawn, spawnSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureApp, stopApp } from "../src/app.mjs";
import "./helpers.mjs"; // its temp folder

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "qagaze.mjs");
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "qagaze-setup-"));
const ENV = { ...process.env, NO_COLOR: "1", QA_HEADED: "", QAGAZE_CLI: "" };
const cli = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: ENV });
/** The CLI without blocking the event loop (the test serves the app in-process). */
const cliAsync = (cwd, args) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env: ENV });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });

const FLOW = `import { flow, step } from "../lib/qa.mjs";\nexport default flow("x", async () => { await step("1. open", async () => {}); });\n`;

/** A repo set up by \`qagaze init\` with two flows: \`built\` has a script, \`todo\` doesn't. */
function repoWithFlows() {
  const repo = tmp();
  assert.equal(cli(repo, ["init", "--dir", repo]).status, 0);
  const qa = path.join(repo, "qagaze");
  for (const id of ["built", "todo"]) writeFileSync(path.join(qa, "flows", `${id}.md`), `---\nid: ${id}\n---\n## Steps\n1. open\n`);
  writeFileSync(path.join(qa, "scripts", "built.flow.mjs"), FLOW);
  return { repo, qa };
}
const editConfig = (qa, fn) => {
  const p = path.join(qa, "qa.config.json");
  const cfg = JSON.parse(readFileSync(p, "utf8"));
  fn(cfg);
  writeFileSync(p, JSON.stringify(cfg));
};

test("the package installs one command, and its launcher works through a symlink", () => {
  const bin = tmp();
  symlinkSync(path.join(ROOT, "bin", "qagaze"), path.join(bin, "qagaze"));
  const r = spawnSync(path.join(bin, "qagaze"), ["--version"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
  // Set up through the launcher, the config records `qagaze` as the command when that's on PATH; else, and
  // through npx, it keeps the npx one.
  const cfg = (repo) => JSON.parse(readFileSync(path.join(repo, "qagaze", "qa.config.json"), "utf8")).cli;
  const [a, b, d] = [tmp(), tmp(), tmp()];
  const env = { ...process.env, NO_COLOR: "1", QAGAZE_CLI: "" };
  const init = (repo, more) => spawnSync(path.join(bin, "qagaze"), ["init", "--dir", repo], { encoding: "utf8", env: { ...env, ...more } });
  assert.equal(init(a, { PATH: `${bin}${path.delimiter}${env.PATH}` }).status, 0);
  assert.equal(cfg(a), "qagaze");
  const node = tmp(); // only node beside the system's own commands: a developer's global qagaze doesn't count
  symlinkSync(process.execPath, path.join(node, "node"));
  const off = init(d, { PATH: [node, "/usr/bin", "/bin"].join(path.delimiter) });
  assert.equal(cfg(d), "npx -y github:sudipnext/qagaze");
  assert.match(off.stdout, /`qagaze` isn't on your PATH/);
  cli(b, ["init", "--dir", b]);
  assert.equal(cfg(b), "npx -y github:sudipnext/qagaze");
  // doctor says when the recorded command can't be found: agents are told to run it.
  editConfig(path.join(b, "qagaze"), (x) => (x.cli = "qagaze-nowhere", x.app.baseUrl = "http://127.0.0.1:9"));
  assert.match(cli(b, ["doctor"]).stdout, /! "cli" in qa\.config\.json is `qagaze-nowhere`, which isn't on your PATH/);
});

test("a second init keeps the old version stamp, so doctor still asks for an update; --force renews everything", () => {
  const { repo, qa } = repoWithFlows();
  const version = () => readFileSync(path.join(qa, ".qagaze-version"), "utf8").trim();
  const now = version();
  writeFileSync(path.join(qa, "lib", "qa.mjs"), "// old\n");
  writeFileSync(path.join(qa, ".qagaze-version"), "0.1.0\n");
  assert.match(cli(repo, ["init", "--dir", repo]).stdout, /already set up with 0\.1\.0: run `qagaze update`/);
  assert.equal(version(), "0.1.0");
  assert.equal(cli(repo, ["init", "--dir", repo, "--force"]).status, 0);
  assert.equal(version(), now);
});

test("commands reject what they don't take, before they do anything", () => {
  const { repo, qa } = repoWithFlows();
  const refused = (args, why) => {
    const r = cli(repo, args);
    assert.equal(r.status, 2, args.join(" ") + r.stdout);
    assert.match(r.stderr, why, args.join(" "));
  };
  refused(["run", "built"], /unexpected argument: built \(did you mean --only built\?\)/);
  refused(["plan", "built"], /did you mean --only built\?/);
  refused(["flows", "--disable", "built", "todo"], /separate ids with commas/);
  refused(["run", "--only", ""], /--only is empty/);
  refused(["crawl", "/home"], /unexpected argument: \/home \(use --start <path>\)/);
  for (const cmd of ["update", "doctor", "bugs", "decisions", "knowledge", "inbox", "dashboard", "discover"]) refused([cmd, "x"], /unexpected argument: x/);
  for (const cmd of ["report", "watch", "stop"]) refused([cmd, "a", "b"], /unexpected argument: b/);
  assert.equal(JSON.parse(readFileSync(path.join(qa, "qa.config.json"), "utf8")).disabled, undefined);
  assert.ok(!existsSync(path.join(qa, "reports", "runs")));
  assert.match(cli(repo, ["run", "-h"]).stdout, /^qagaze run \[options\]/);
  const bare = tmp();
  assert.match(cli(bare, ["init", "-h"]).stdout, /^qagaze init/);
  assert.ok(!existsSync(path.join(bare, "qagaze")));
});

test("new: a title is written as given; its script is stamped by name", () => {
  const { repo, qa } = repoWithFlows();
  assert.equal(cli(repo, ["new", "pay", "--title", "Pay $& and $$5"]).status, 0);
  assert.match(readFileSync(path.join(qa, "flows", "pay.md"), "utf8"), /^title: Pay \$& and \$\$5$/m);
  assert.equal(cli(repo, ["stamp", "built"]).stdout.trim(), "✓ stamped built (scripts/built.flow.mjs)");
});

test("the QA folder is found from the repo, inside it and below it; without one, exit 2 says how to start", () => {
  const { repo, qa } = repoWithFlows();
  mkdirSync(path.join(repo, "src", "deep"), { recursive: true });
  for (const cwd of [repo, qa, path.join(qa, "scripts"), path.join(repo, "src", "deep")]) assert.match(cli(cwd, ["flows"]).stdout, /^built /m, cwd);
  for (const args of [["flows"], ["update"], ["run"]]) {
    const r = cli(tmp(), args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /run `qagaze init`/);
  }
});

test("update refreshes the files QAGaze owns and leaves yours alone", () => {
  const { repo, qa } = repoWithFlows();
  writeFileSync(path.join(qa, "lib", "qa.mjs"), "// old\n");
  writeFileSync(path.join(qa, ".qagaze-version"), "0.1.0\n");
  assert.match(cli(repo, ["doctor"]).stdout, /! qagaze\/lib is from 0\.1\.0/);
  const mine = readFileSync(path.join(qa, "qa.config.json"), "utf8");
  const up = cli(repo, ["update"]);
  assert.equal(up.status, 0, up.stderr);
  assert.match(up.stdout, /↻ lib\/qa\.mjs/);
  assert.match(up.stdout, /QAGaze 0\.1\.0 → /);
  assert.equal(readFileSync(path.join(qa, "lib", "qa.mjs"), "utf8"), readFileSync(path.join(ROOT, "runtime", "qa.mjs"), "utf8"));
  assert.equal(readFileSync(path.join(qa, "scripts", "built.flow.mjs"), "utf8"), FLOW);
  assert.equal(readFileSync(path.join(qa, "qa.config.json"), "utf8"), mine);
});

test("a folder from a newer QAGaze: the CLI has to follow, `update` doesn't take the folder back", () => {
  const { repo, qa } = repoWithFlows();
  const stamp = path.join(qa, ".qagaze-version");
  const now = readFileSync(stamp, "utf8").trim();
  writeFileSync(stamp, "10.0.0\n");
  writeFileSync(path.join(qa, "lib", "qa.mjs"), "// newer\n");
  assert.match(cli(repo, ["doctor"]).stdout, /! qagaze\/lib is from 10\.0\.0, CLI is .*: run `qagaze upgrade`/);
  assert.match(cli(repo, ["init", "--dir", repo]).stdout, /already set up with 10\.0\.0: newer than this CLI .*: run `qagaze upgrade`/);
  const r = cli(repo, ["update"]);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /run `qagaze upgrade` instead.*delete qagaze\/\.qagaze-version/);
  assert.equal(readFileSync(path.join(qa, "lib", "qa.mjs"), "utf8"), "// newer\n");
  // The way back it names, and stamps that say nothing about newer or older.
  for (const old of [null, "0.6.10", `${now}-rc.1`, "dev"]) {
    old === null ? rmSync(stamp) : writeFileSync(stamp, old);
    assert.equal(cli(repo, ["update"]).status, 0, String(old));
    assert.equal(readFileSync(stamp, "utf8").trim(), now);
  }
});

test("QAGaze's own files get into git whatever the repo ignores; doctor says when they don't, or when the runtime is gone", () => {
  const repo = tmp();
  const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout;
  git("init", "-q");
  writeFileSync(path.join(repo, ".gitignore"), "lib/\n.env.*\n"); // Python's usual one
  assert.doesNotMatch(cli(repo, ["init", "--dir", repo]).stdout, /git ignores/);
  const qa = path.join(repo, "qagaze");
  editConfig(qa, (cfg) => (cfg.app.baseUrl = "http://127.0.0.1:9"));
  writeFileSync(path.join(qa, ".env.qa"), "A=1\n");
  const added = git("status", "--porcelain", "-uall");
  for (const f of ["lib/qa.mjs", ".env.qa.example"]) assert.ok(added.includes(`qagaze/${f}`), f);
  assert.ok(!added.includes("qagaze/.env.qa\n"));
  // A folder from before: its .gitignore has only the first two lines.
  writeFileSync(path.join(qa, ".gitignore"), ".env.qa\nreports/\n");
  const doctor = () => cli(repo, ["doctor"]).stdout;
  assert.match(doctor(), /! git ignores qagaze\/lib\/qa\.mjs, qagaze\/\.env\.qa\.example: .*add `!lib\/` and `!\.env\.qa\.example`/);
  writeFileSync(path.join(repo, ".gitignore"), "qagaze/\n");
  assert.match(doctor(), /! git ignores the whole qagaze\/ folder/);
  rmSync(path.join(qa, "lib"), { recursive: true });
  const out = doctor();
  assert.match(out, /✗ qagaze\/lib\/qa\.mjs is missing.*run `qagaze update`/);
  assert.doesNotMatch(out, /✓ runtime lib/);
  const run = cli(repo, ["run"]);
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.stderr, /no flows selected/);
  cli(repo, ["new", "a"]);
  assert.match(cli(repo, ["run"]).stderr, /qagaze\/lib\/qa\.mjs is missing.*run `qagaze update`/);
});

test("git never picks up .env.qa and reports/, also on a branch without qagaze/ and in a worktree", () => {
  const root = tmp();
  const app = path.join(root, "apps", "[web]"); // a monorepo, with a name that is a glob
  mkdirSync(app, { recursive: true });
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(root, "init", "-qb", "main");
  writeFileSync(path.join(root, "app.js"), "1\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "app");
  git(root, "checkout", "-qb", "add-qa");
  const exclude = path.join(root, ".git", "info", "exclude");
  writeFileSync(exclude, "mine"); // no newline at its end
  assert.match(cli(app, ["init", "--dir", app]).stdout, /\+ .*\.env\.qa, .*reports\/ in .*info\/exclude/);
  const text = readFileSync(exclude, "utf8");
  assert.match(text, /^mine\n#/);
  cli(app, ["init", "--dir", app]);
  cli(app, ["update"]);
  assert.equal(readFileSync(exclude, "utf8"), text, "added once");
  const secret = (dir) => {
    mkdirSync(path.join(dir, "qagaze", "reports"), { recursive: true });
    for (const f of [".env.qa", "reports/dashboard.json"]) writeFileSync(path.join(dir, "qagaze", f), "QA_PASSWORD=x\n");
  };
  secret(app);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "qa");
  git(root, "checkout", "-q", "main"); // takes qagaze/.gitignore away, leaves the untracked files
  assert.ok(existsSync(path.join(app, "qagaze", ".env.qa")));
  assert.equal(git(root, "status", "--porcelain"), "");
  const wt = path.join(tmp(), "wt");
  git(root, "worktree", "add", "-q", wt, "-b", "other");
  secret(path.join(wt, "apps", "[web]"));
  assert.equal(git(wt, "status", "--porcelain"), "");

  // A clone doesn't have the lines: doctor says so, update adds them, also when git's template left no info/ folder.
  git(root, "checkout", "-q", "add-qa");
  editConfig(path.join(app, "qagaze"), (c) => (c.app.baseUrl = "http://127.0.0.1:9"));
  rmSync(path.dirname(exclude), { recursive: true });
  const warning = /! only qagaze\/\.gitignore keeps .*\.env\.qa and .*reports\/ out of git.*`qagaze update`/;
  assert.match(cli(app, ["doctor"]).stdout, warning);
  assert.equal(cli(app, ["update"]).status, 0);
  assert.doesNotMatch(cli(app, ["doctor"]).stdout, /out of git|NOT gitignored/);
  // Its own exclude file doesn't help the rest of the team.
  writeFileSync(path.join(app, "qagaze", ".gitignore"), "reports/\n");
  assert.match(cli(app, ["doctor"]).stdout, /✗ qagaze\/\.env\.qa is NOT gitignored for the others/);
  assert.doesNotMatch(cli(repoWithFlows().repo, ["doctor"]).stdout, /out of git|gitignored/); // not a git repo
});

test("a .git that can't be written (an agent's sandbox) doesn't stop init", { skip: process.getuid?.() === 0 && "root may write anywhere" }, () => {
  const repo = tmp();
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const info = path.join(repo, ".git", "info");
  rmSync(info, { recursive: true, force: true });
  chmodSync(path.join(repo, ".git"), 0o555);
  const r = cli(repo, ["init"]);
  chmodSync(path.join(repo, ".git"), 0o755);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /couldn't add \/qagaze\/\.env\.qa and \/qagaze\/reports\/ to \.git\/info\/exclude \(EACCES\)/);
});

test("a flow may have a name every object has; `new` works without the template file and the flows folder", () => {
  const { repo, qa } = repoWithFlows();
  rmSync(path.join(qa, "flows"), { recursive: true });
  assert.equal(cli(repo, ["new", "constructor"]).status, 0);
  assert.match(readFileSync(path.join(qa, "flows", "constructor.md"), "utf8"), /^id: constructor\ntitle: constructor\n[^]*## Steps/m);
  const listed = () => JSON.parse(cli(repo, ["flows", "--json"]).stdout).find((f) => f.id === "constructor").disabled;
  assert.equal(listed(), null);
  assert.doesNotMatch(cli(repo, ["flows"]).stdout, /disabled/);
  assert.doesNotMatch(cli(repo, ["plan"]).stdout, /disabled/);
  assert.equal(cli(repo, ["flows", "--disable", "constructor", "--reason", "later"]).status, 0);
  assert.equal(listed(), "later");
  assert.match(cli(repo, ["constructor"]).stderr, /unknown command: constructor/);
  assert.match(cli(repo, ["flows", "--constructor"]).stderr, /unknown flag --constructor/);
});

test("doctor names a `data:` value that doesn't exist", () => {
  const { repo, qa } = repoWithFlows();
  editConfig(qa, (c) => (c.app.baseUrl = "http://127.0.0.1:9"));
  writeFileSync(path.join(qa, "flows", "built.md"), "---\nid: built\ndata: reed\n---\n## Steps\n1. open\n");
  assert.equal(cli(repo, ["stamp", "built"]).status, 0);
  assert.match(cli(repo, ["doctor"]).stdout, /! flow built: .*`data: reed` is none of read, write, setup$/m);
});

test("a config saved with a byte order mark is read, by every command that uses or changes it", () => {
  const { repo, qa } = repoWithFlows();
  const p = path.join(qa, "qa.config.json");
  writeFileSync(p, "\uFEFF" + readFileSync(p, "utf8"));
  assert.equal(cli(repo, ["plan"]).status, 0);
  assert.equal(cli(repo, ["flows", "--disable", "todo"]).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")).disabled, { todo: "" });
});

test("a file that can't be written is one line, not a stack trace, and the dashboard doesn't run on without a link", { skip: process.getuid?.() === 0 && "root may write anywhere" }, (t) => {
  const { repo, qa } = repoWithFlows();
  const reports = path.join(qa, "reports");
  mkdirSync(reports, { recursive: true });
  chmodSync(reports, 0o555); // as after a run in a container
  t.after(() => chmodSync(reports, 0o755));
  for (const args of [["dashboard", "--port", "47931"], ["run"]]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: ENV, timeout: 10_000 });
    assert.equal(r.status, 1, args.join(" ")); // null: it was still running
    assert.match(r.stderr, /^qagaze: EACCES: permission denied.*reports.*\(check who owns it: .*\)\n$/, args.join(" "));
  }
});

test("stamping twice keeps one header; a flow without a script can't be stamped", () => {
  const { repo, qa } = repoWithFlows();
  for (let i = 0; i < 2; i++) assert.equal(cli(repo, ["stamp", "built"]).status, 0);
  assert.equal(readFileSync(path.join(qa, "scripts", "built.flow.mjs"), "utf8").match(/^\/\/ qagaze flow: built spec:[0-9a-f]{12} script:[0-9a-f]{12}$/gm).length, 1);
  const r = cli(repo, ["stamp", "todo"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /flow todo has no script/);
});

test("a run where nothing is built skips everything; --strict fails it", async (t) => {
  const { repo, qa } = repoWithFlows();
  const server = http.createServer((req, res) => res.end("ok")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  editConfig(qa, (cfg) => {
    cfg.app.baseUrl = `http://127.0.0.1:${server.address().port}`;
    cfg.browser.executablePath = process.execPath; // must exist; no flow launches it here
  });
  const run = await cliAsync(repo, ["run", "--only", "todo,built"]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /Not built: built, todo\./);
  const runDir = path.join(qa, "reports", readlinkSync(path.join(qa, "reports", "latest")));
  const r = JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8"));
  assert.deepEqual(r.flows.map((f) => [f.id, f.status, f.error]), [["built", "skipped", "not built"], ["todo", "skipped", "not built"]]);
  assert.match(readFileSync(path.join(runDir, "summary.md"), "utf8"), /Not built: .*todo/);
  const strict = await cliAsync(repo, ["run", "--only", "todo,built", "--strict"]);
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  assert.match(strict.stdout, /todo: not built.*fails the gate \(--strict\)/);
});

test("run leaves out what plan and doctor say it does, before anything starts", async (t) => {
  const { repo, qa } = repoWithFlows();
  const server = http.createServer((req, res) => res.end("ok")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  editConfig(qa, (cfg) => {
    cfg.app.baseUrl = `http://127.0.0.1:${server.address().port}`;
    cfg.browser.executablePath = process.execPath; // must exist; every flow is left out, so nothing launches it
    cfg.disabled = { off: "" };
  });
  // off: not built either, and switched off: that's the reason, and --strict doesn't fail for it.
  for (const [id, front] of Object.entries({ billing: "requires:\n  - QAGAZE_T_CARD", refund: "after: [billing]", signup: "data: setup", tweaked: "data: read", off: "data: read" })) {
    writeFileSync(path.join(qa, "flows", `${id}.md`), `---\nid: ${id}\n${front}\n---\n## Steps\n1. open\n`);
    if (id === "off") continue;
    writeFileSync(path.join(qa, "scripts", `${id}.flow.mjs`), FLOW);
    assert.equal(cli(repo, ["stamp", id]).status, 0);
  }
  writeFileSync(path.join(qa, "scripts", "orphan.flow.mjs"), FLOW);
  writeFileSync(path.join(qa, "scripts", "tweaked.flow.mjs"), readFileSync(path.join(qa, "scripts", "tweaked.flow.mjs"), "utf8").replace("async () => {});", "async () => { /* no check */ });"));

  const plan = JSON.parse((await cliAsync(repo, ["plan", "--json"])).stdout);
  assert.deepEqual(plan.run, []);
  const why = Object.fromEntries(plan.skip.map((f) => [f.id, f.why]));
  assert.deepEqual(why, {
    billing: "no value for QAGAZE_T_CARD (.env.qa, the shell or --env)", built: "not built (unstamped)", off: "disabled: switched off (qagaze flows --enable off)", orphan: "not built: no flows/orphan.md",
    refund: "runs after billing, which won't run", signup: "mode standard: this flow signs up accounts or seeds/resets data (data: setup); needs mode full", todo: "not built", tweaked: "not built (edited)",
  });
  const run = await cliAsync(repo, ["run"]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  for (const [id, reason] of Object.entries(why)) assert.ok(run.stdout.includes(`skip: ${id}: ${reason}`), `${id}: ${reason}\n${run.stdout}`);
  const runDir = path.join(qa, "reports", readlinkSync(path.join(qa, "reports", "latest")));
  const r = JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8"));
  assert.ok(r.flows.every((f) => f.status === "skipped" && f.steps.length === 0));
  assert.deepEqual([r.run.notBuilt, r.run.disabled, r.run.skippedByMode], [["built", "orphan", "todo", "tweaked"], ["off"], ["signup"]]);

  const doctor = (await cliAsync(repo, ["doctor"])).stdout;
  assert.match(doctor, /! flow billing: runs skip it: no value for QAGAZE_T_CARD \(\.env\.qa/);
  assert.match(doctor, /! flow refund: runs skip it: runs after billing/);
  assert.match(doctor, /! flow tweaked: script edited since its stamp/);
  // The name given for one run is enough: the flow starts (and fails here, there's no browser).
  assert.match((await cliAsync(repo, ["run", "--only", "billing", "--env", "QAGAZE_T_CARD=4242"])).stdout, /GATE FAILED/);
});

test("discover shows the folder an app runs in, and names a port bound to another address without asking it", async (t) => {
  const server = http.createServer((req, res) => res.setHeader("content-type", "text/html").end("<title>Shop</title>")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const { port } = server.address();
  const bin = tmp(); // a stub ss that lists this server and a VPN address
  writeFileSync(path.join(bin, "ss"), `#!/bin/sh\necho 'LISTEN 0 511 127.0.0.1:${port} 0.0.0.0:* users:(("node",pid=${process.pid},fd=20))'\necho 'LISTEN 0 511 100.64.0.9:4999 0.0.0.0:*'\n`);
  chmodSync(path.join(bin, "ss"), 0o755);
  const env = { ...ENV, PATH: `${bin}${path.delimiter}${ENV.PATH}` };
  const run = (...args) => new Promise((done) => execFile(process.execPath, [CLI, "discover", ...args], { encoding: "utf8", env }, (_, stdout) => done(stdout)));
  const found = JSON.parse(await run("--json"));
  assert.deepEqual(found.apps.map((a) => [a.port, a.title, a.cwd]), [[port, "Shop", existsSync("/proc/self/cwd") ? process.cwd() : null]]);
  assert.deepEqual(found.notChecked, [{ host: "100.64.0.9", port: 4999 }]);
  assert.match(await run(), /not checked, bound to another address: 100\.64\.0\.9:4999/);
  assert.doesNotMatch(await run("--help"), /ask the user/);
});

test("doctor without qagaze/ still checks the browser, and names the pinned Playwright to install one", () => {
  // An empty PATH and browsers folder: no Chrome of any kind (skipped where one is in /Applications).
  if (existsSync("/Applications/Google Chrome.app")) return;
  const r = spawnSync(process.execPath, [CLI, "doctor"], { cwd: tmp(), encoding: "utf8", env: { ...ENV, PATH: tmp(), PLAYWRIGHT_BROWSERS_PATH: tmp() } });
  const pinned = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).dependencies["@playwright/test"];
  assert.ok(r.stdout.includes(`npx -y playwright@${pinned} install chromium`), r.stdout);
  assert.match(r.stdout, /✗ no qagaze\/ in this repo/);
});

test("doctor checks Node, Playwright and the browser, and says how to fix a wrong browser path", () => {
  const { repo, qa } = repoWithFlows();
  editConfig(qa, (cfg) => (cfg.app.baseUrl = "http://127.0.0.1:9")); // nothing listens: fast
  const out = cli(repo, ["doctor"]).stdout;
  assert.match(out, /✓ node \d+\./);
  assert.match(out, /✓ playwright \d+\.\d+\.\d+/);
  assert.match(out, /browser /);
  assert.match(out, /! flow todo: no script yet/);
  editConfig(qa, (cfg) => (cfg.browser.executablePath = path.join(tmp(), "no-chrome")));
  assert.match(cli(repo, ["doctor"]).stdout, /✗ browser\.executablePath in qa\.config\.json doesn't exist/);
});

test("a script Node can't parse: flows, stamp and doctor name the file and line", () => {
  const { repo, qa } = repoWithFlows();
  assert.equal(cli(repo, ["stamp", "built"]).status, 0);
  const script = path.join(qa, "scripts", "built.flow.mjs");
  writeFileSync(script, `${readFileSync(script, "utf8")}const x = ;\n`);
  const line = readFileSync(script, "utf8").trimEnd().split("\n").length;
  const why = `scripts/built.flow.mjs:${line}: Unexpected token ';'`;
  const flows = JSON.parse(cli(repo, ["flows", "--json"]).stdout);
  const built = (Array.isArray(flows) ? flows : flows.flows).find((f) => f.id === "built");
  assert.deepEqual([built.state, built.syntaxError], ["broken", why]);
  assert.ok(cli(repo, ["flows"]).stdout.includes(`- ${why}`));
  const stamp = cli(repo, ["stamp", "built"]);
  assert.notEqual(stamp.status, 0);
  assert.ok(stamp.stderr.includes(`built: not stamped: ${why}`), stamp.stderr);
  editConfig(qa, (cfg) => (cfg.app.baseUrl = "http://127.0.0.1:9"));
  assert.ok(cli(repo, ["doctor"]).stdout.includes(`flow built: ${why}`));
});

test("doctor: an app that can't be started because its port is taken or its command doesn't exist", async (t) => {
  const { repo, qa } = repoWithFlows();
  const server = http.createServer((req, res) => res.writeHead(503).end()).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const doctor = async (start, port) => {
    editConfig(qa, (cfg) => Object.assign(cfg.app, { baseUrl: `http://127.0.0.1:${port}`, start }));
    return (await cliAsync(repo, ["doctor"])).stdout.split("\n").find((l) => l.includes("app not up"));
  };
  assert.match(await doctor("node server.js", server.address().port), /^✗ .*something uses that port already: `node server\.js` will probably fail/);
  if (process.platform === "win32") return;
  assert.match(await doctor("no-such-program dev", 9), /^✗ .*the shell finds no `no-such-program`/);
  for (const fine of ["node server.js", "cd . && node server.js", "PORT=1 no-such-program"]) assert.match(await doctor(fine, 9), /^! /, fine);
});

test("the app is started without opening the user's browser", async () => {
  const dir = tmp();
  const port = await new Promise((resolve) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  writeFileSync(path.join(dir, "app.mjs"), `import http from "node:http";\nhttp.createServer((q, r) => r.end(String(process.env.BROWSER))).listen(${port}, "127.0.0.1");\n`);
  const baseUrl = `http://127.0.0.1:${port}`;
  const config = { app: { baseUrl, healthPath: "/", start: `"${process.execPath}" app.mjs`, cwd: ".", startTimeoutSec: 15 } };
  const before = process.env.BROWSER;
  process.env.BROWSER = "firefox"; // the shell's own choice doesn't leak into the app either
  const app = await ensureApp(config, dir, dir, { log: () => {} });
  try {
    assert.equal(await (await fetch(baseUrl)).text(), "none");
  } finally {
    await stopApp(config, dir, app, () => {});
    if (before === undefined) delete process.env.BROWSER;
    else process.env.BROWSER = before;
  }
});

test("install-skill --project puts the skill in both agent folders and touches nothing else there", () => {
  const repo = tmp();
  const other = path.join(repo, ".claude", "skills", "someone-elses");
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(other, "SKILL.md"), "---\nname: someone-elses\n---\n");
  const r = cli(repo, ["install-skill", "--project"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const dir of [".claude", ".agents"]) assert.match(readFileSync(path.join(repo, dir, "skills", "qagaze", "SKILL.md"), "utf8"), /^name: qagaze$/m);
  assert.ok(existsSync(path.join(other, "SKILL.md")));
});

test("install-skill: a linked skill folder stays a link; an agent that can't have it doesn't cost the others theirs", { skip: process.platform === "win32" && "links" }, () => {
  const repo = tmp();
  const skills = path.join(repo, ".claude", "skills");
  const dotfiles = path.join(repo, "dotfiles");
  mkdirSync(skills, { recursive: true });
  mkdirSync(dotfiles);
  symlinkSync(dotfiles, path.join(skills, "qagaze"));
  let r = cli(repo, ["install-skill", "--project"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readlinkSync(path.join(skills, "qagaze")), dotfiles);
  assert.ok(existsSync(path.join(dotfiles, "SKILL.md")));
  // Linked to the very folder it's copied from.
  rmSync(path.join(skills, "qagaze"));
  symlinkSync(path.join(ROOT, "skills", "qagaze"), path.join(skills, "qagaze"));
  assert.equal(cli(repo, ["install-skill", "--project"]).status, 0);

  rmSync(path.join(skills, "qagaze"));
  rmSync(path.join(repo, ".agents"), { recursive: true });
  writeFileSync(path.join(skills, "qagaze"), "a file");
  r = cli(repo, ["install-skill", "--project"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^✗ .*\.claude\/skills\/qagaze: /m);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
  assert.ok(existsSync(path.join(repo, ".agents", "skills", "qagaze", "SKILL.md")));
});

/** A git repo with this package in it, a clone of it as the installed tool, and a HOME with stub npm and npx. */
function installed() {
  const [origin, home] = [tmp(), tmp()];
  for (const f of ["bin", "src", "runtime", "templates", "skills", "package.json", "install.sh"]) cpSync(path.join(ROOT, f), path.join(origin, f), { recursive: true });
  const env = { ...ENV, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.test" };
  const stubs = tmp();
  for (const name of ["npm", "npx"]) {
    writeFileSync(path.join(stubs, name), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(stubs, name), 0o755);
  }
  env.PATH = `${stubs}${path.delimiter}${env.PATH}`;
  delete env.QAGAZE_CLI;
  const sh = (cmd, cwd = origin, more = {}) => spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", env: { ...env, ...more } });
  const commit = () => assert.equal(sh("git add -A && git commit -qm x").status, 0);
  assert.equal(sh("git init -q").status, 0);
  commit();
  return { origin, home, stubs, sh, commit };
}

test("upgrade refreshes the installed skill copies and adds none; a failed pull is one line, not a stack trace", () => {
  const { origin, home, sh, commit } = installed();
  const tool = path.join(home, ".qagaze");
  assert.equal(sh(`git clone -q "${origin}" "${tool}"`).status, 0);
  symlinkSync(path.join(ROOT, "node_modules"), path.join(tool, "node_modules"));
  const skill = (agent) => path.join(home, agent, "skills", "qagaze", "SKILL.md");
  mkdirSync(path.dirname(skill(".claude")), { recursive: true });
  writeFileSync(skill(".claude"), "old");
  mkdirSync(path.join(home, ".codex")); // an agent without the skill: its owner removed it
  writeFileSync(path.join(origin, "skills", "qagaze", "SKILL.md"), "NEW SKILL RULE\n");
  commit();
  const up = sh(`"${process.execPath}" "${tool}/bin/qagaze.mjs" upgrade`);
  assert.equal(up.status, 0, up.stdout + up.stderr);
  assert.equal(readFileSync(skill(".claude"), "utf8"), "NEW SKILL RULE\n");
  assert.ok(!existsSync(skill(".codex")));

  writeFileSync(path.join(origin, "package.json"), "{}");
  commit();
  writeFileSync(path.join(tool, "package.json"), readFileSync(path.join(tool, "package.json"), "utf8") + "\n"); // a local change in the way
  const bad = sh(`"${process.execPath}" "${tool}/bin/qagaze.mjs" upgrade`);
  assert.equal(bad.status, 1);
  assert.ok(bad.stderr.includes(`git pull failed in ${tool}`), bad.stderr);
  assert.doesNotMatch(bad.stderr, /\n\s+at /);
});

test("install.sh: a relative QAGAZE_HOME and QAGAZE_BIN give a command that runs", () => {
  const { origin, home, sh } = installed();
  const cwd = tmp();
  mkdirSync(path.join(home, ".claude"));
  const r = sh(`sh "${origin}/install.sh"`, cwd, { QAGAZE_REPO: origin, QAGAZE_HOME: "tools/qagaze", QAGAZE_BIN: "bin" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(spawnSync(path.join(cwd, "bin", "qagaze"), ["--version"], { encoding: "utf8" }).status, 0);
  assert.ok(existsSync(path.join(home, ".claude", "skills", "qagaze", "SKILL.md")));
});

test("install.sh says what is left to do instead of `done` when a part of it failed", () => {
  const { origin, stubs, sh } = installed();
  const install = (more) => sh(`sh "${origin}/install.sh"`, origin, { QAGAZE_REPO: origin, ...more });
  writeFileSync(path.join(stubs, "npm"), "#!/bin/sh\necho 'npm error code ENOTFOUND' >&2\nexit 1\n");
  const failed = install();
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /npm error code ENOTFOUND/);
  assert.match(failed.stderr, /not finished yet:\n {2}- npm install failed in .*run this installer again/);
  assert.doesNotMatch(failed.stdout, /done\./);
  writeFileSync(path.join(stubs, "npm"), "#!/bin/sh\nexit 0\n");
  const again = install();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /done\. Restart your coding agent/);
  // No Node anywhere: only the system's own tools.
  const bare = tmp();
  for (const tool of ["sh", "git", "mkdir", "ln", "sed", "ls", "sort", "dirname", "readlink"]) symlinkSync(sh(`command -v ${tool}`).stdout.trim(), path.join(bare, tool));
  const noNode = sh(`sh "${origin}/install.sh"`, origin, { QAGAZE_REPO: origin, PATH: bare, HOME: tmp(), NVM_DIR: tmp() });
  assert.equal(noNode.status, 1, noNode.stdout);
  assert.match(noNode.stderr, /not finished yet:\n {2}- no Node\.js >= 20 with npm found: install it/);
});

test("install.sh installs the pinned Playwright and a Chromium", () => {
  const install = readFileSync(path.join(ROOT, "install.sh"), "utf8");
  assert.match(install, /npx -y "playwright@\$\{PW_VERSION/);
  assert.match(install, /install chromium/);
  assert.doesNotMatch(install, /npx playwright install/, "an unpinned Playwright brings another Chromium");
  assert.equal(spawnSync("sh", ["-n", path.join(ROOT, "install.sh")]).status, 0);
});
