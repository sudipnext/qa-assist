// QAGaze was qa-assist until 0.6: `qagaze update` moves qa-assist/ to qagaze/, every other command refuses an
// unmoved repo, the qa-assist alias still works, and files written under the old name still parse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listFlows, stampScript } from "../src/flows.mjs";
import { withBlock } from "../src/knowledge.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const CLI = path.join(ROOT, "bin", "qagaze.mjs");
const HINT = "run `qagaze update` to move qa-assist/ to qagaze/";
const NOTICE = "qa-assist is now qagaze; this alias goes away in 0.7";
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };

const run = (cwd, args, bin = CLI) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", QA_ASSIST_CLI: "" } });
const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });

/** A repo set up by qa-assist < 0.6: qa-assist/ with the old version stamp, cli and AGENTS.md pointer. */
function oldRepo({ withGit }) {
  const repo = mkdtempSync(path.join(os.tmpdir(), "qagaze-rename-"));
  if (withGit) git(repo, "init", "-q");
  assert.equal(run(repo, ["init", "--dir", repo, "--link-agents"]).status, 0);
  renameSync(path.join(repo, "qagaze"), path.join(repo, "qa-assist"));
  const qa = path.join(repo, "qa-assist");
  rmSync(path.join(qa, ".qagaze-version"));
  writeFileSync(path.join(qa, ".qa-assist-version"), "0.5.0\n");
  const cfgPath = path.join(qa, "qa.config.json");
  writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace('"npx -y github:sudipnext/qagaze"', '"qa-assist"'));
  writeFileSync(path.join(repo, "AGENTS.md"), readFileSync(path.join(repo, "AGENTS.md"), "utf8").replace("qagaze/AGENTS.md", "qa-assist/AGENTS.md"));
  writeFileSync(path.join(qa, ".env.qa"), "TEST_EMAIL=x\n"); // gitignored: must move along
  if (withGit) {
    git(repo, "add", "-A");
    assert.equal(git(repo, "commit", "-qm", "old").status, 0);
  }
  return repo;
}

function assertMoved(repo, out) {
  const qa = path.join(repo, "qagaze");
  assert.ok(!existsSync(path.join(repo, "qa-assist")), "qa-assist/ is gone");
  assert.ok(existsSync(path.join(qa, "qa.config.json")));
  assert.equal(readFileSync(path.join(qa, ".env.qa"), "utf8"), "TEST_EMAIL=x\n", "ignored files move too");
  assert.equal(readFileSync(path.join(qa, ".qagaze-version"), "utf8").trim(), JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
  assert.ok(!existsSync(path.join(qa, ".qa-assist-version")), "old version stamp removed");
  assert.equal(JSON.parse(readFileSync(path.join(qa, "qa.config.json"), "utf8")).cli, "qagaze");
  assert.match(readFileSync(path.join(repo, "AGENTS.md"), "utf8"), /`qagaze\/AGENTS\.md`/);
  assert.doesNotMatch(readFileSync(path.join(repo, "AGENTS.md"), "utf8"), /qa-assist/);
  assert.match(out, /QAGaze 0\.5\.0 → /);
  assert.match(out, /→ AGENTS\.md: points at qagaze\/AGENTS\.md/);
  assert.match(out, /→ qa\.config\.json cli: qagaze/);
}

test("update moves qa-assist/ to qagaze/ with git mv in a git repo", () => {
  const repo = oldRepo({ withGit: true });
  const r = run(repo, ["update"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /→ qa-assist\/ → qagaze\/ \(git mv: commit the move\)/);
  assertMoved(repo, r.stdout);
  const status = git(repo, "status", "--porcelain").stdout;
  assert.match(status, /^R. qa-assist\/qa\.config\.json -> qagaze\/qa\.config\.json$/m, status);
  assert.match(status, /^R. qa-assist\/lib\/qa\.mjs -> qagaze\/lib\/qa\.mjs$/m, "history follows the files");
  // The moved repo works again.
  assert.equal(run(repo, ["flows"]).status, 0);
});

test("update renames qa-assist/ to qagaze/ outside git; from inside the old folder too", () => {
  const repo = oldRepo({ withGit: false });
  const r = run(path.join(repo, "qa-assist", "flows"), ["update"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /→ qa-assist\/ → qagaze\/ \(renamed\)/);
  assertMoved(repo, r.stdout);
});

test("update refuses when both qa-assist/ and qagaze/ exist", () => {
  const repo = oldRepo({ withGit: false });
  assert.equal(run(path.join(os.tmpdir()), ["init", "--dir", path.join(repo, "x")]).status, 0);
  renameSync(path.join(repo, "x", "qagaze"), path.join(repo, "qagaze"));
  for (const cwd of [repo, path.join(repo, "qagaze"), path.join(repo, "qa-assist")]) {
    const r = run(cwd, ["update"]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /both qa-assist\/ and qagaze\/ are in /);
  }
  assert.ok(existsSync(path.join(repo, "qa-assist", ".qa-assist-version")), "nothing moved");
  // Other commands use qagaze/; doctor says the old folder is still there.
  assert.match(run(repo, ["doctor"]).stdout, /! qa-assist\/ \(the old name\) is still next to qagaze\//);
});

test("every other command in an unmoved repo exits 2 with the update hint", () => {
  const repo = oldRepo({ withGit: false });
  for (const [cwd, args] of [
    [repo, ["flows"]],
    [repo, ["doctor"]],
    [repo, ["run"]],
    [repo, ["bugs"]],
    [repo, ["init"]],
    [path.join(repo, "qa-assist", "scripts"), ["stamp", "--all"]],
  ]) {
    const r = run(cwd, args);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.ok(r.stderr.includes(HINT), `${args.join(" ")}: ${r.stderr}`);
  }
  assert.ok(!existsSync(path.join(repo, "qagaze")), "init didn't make a second folder");
});

test("the qa-assist alias prints the notice and runs qagaze", () => {
  const node = run(ROOT, ["--version"], path.join(ROOT, "bin", "qa-assist.mjs"));
  assert.equal(node.status, 0);
  assert.equal(node.stderr, `${NOTICE}\n`);
  assert.equal(node.stdout.trim(), JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
  const help = run(ROOT, ["--help"], path.join(ROOT, "bin", "qa-assist.mjs"));
  assert.match(help.stdout, /^QAGaze [\d.]+: /);
  assert.match(help.stdout, /Usage: qagaze <command>/);
  // The shell launcher alias (old install.sh links point at it).
  const sh = spawnSync(path.join(ROOT, "bin", "qa-assist"), ["--version"], { encoding: "utf8" });
  assert.equal(sh.status, 0, sh.stderr);
  assert.equal(sh.stderr, `${NOTICE}\n`);
  assert.equal(sh.stdout.trim(), node.stdout.trim());
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "qagaze");
  assert.deepEqual(pkg.bin, { qagaze: "bin/qagaze.mjs", "qa-assist": "bin/qa-assist.mjs" });
});

test("files written under the old name still parse: flow script header, report markers", () => {
  const qa = mkdtempSync(path.join(os.tmpdir(), "qagaze-compat-"));
  mkdirSync(path.join(qa, "flows"));
  mkdirSync(path.join(qa, "scripts"));
  writeFileSync(path.join(qa, "flows", "a.md"), "---\nid: a\n---\n## Steps\n1. open\n");
  const script = path.join(qa, "scripts", "a.flow.mjs");
  writeFileSync(script, 'export default async () => { await step("1. open", async () => {}); };\n');
  stampScript(listFlows(qa)[0]);
  const hash = /spec:([0-9a-f]{12})/.exec(readFileSync(script, "utf8"))[1];
  assert.match(readFileSync(script, "utf8"), /^\/\/ qagaze flow: a spec:[0-9a-f]{12}$/m);
  // A script stamped by qa-assist < 0.6 is still ok; restamping writes the new header once.
  writeFileSync(script, readFileSync(script, "utf8").replace("// qagaze flow:", "// qa-assist flow:"));
  assert.deepEqual(listFlows(qa).map((f) => [f.id, f.state]), [["a", "ok"]]);
  stampScript(listFlows(qa)[0]);
  const text = readFileSync(script, "utf8");
  assert.equal(text.match(/ flow: a spec:/g).length, 1);
  assert.ok(text.startsWith(`// qagaze flow: a spec:${hash}\n`));

  // Marker blocks: an old `qa-assist:` block is replaced by the new one, never duplicated.
  const md = "# QA\n\n<!-- qa-assist:decisions (old) -->\nold\n<!-- /qa-assist:decisions -->\n\nFull report: x\n";
  const next = withBlock(md, "<!-- qagaze:decisions -->\nnew\n<!-- /qagaze:decisions -->", "decisions");
  assert.equal(next, "# QA\n\n<!-- qagaze:decisions -->\nnew\n<!-- /qagaze:decisions -->\n\nFull report: x\n");
});

test("install-skill installs skills/qagaze and replaces our old qa-assist skill, not someone else's", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "qagaze-skill-"));
  const [claude, agents] = [path.join(repo, ".claude", "skills"), path.join(repo, ".agents", "skills")];
  mkdirSync(path.join(claude, "qa-assist"), { recursive: true });
  writeFileSync(path.join(claude, "qa-assist", "SKILL.md"), "---\nname: qa-assist\ndescription: old\n---\n");
  mkdirSync(path.join(agents, "qa-assist"), { recursive: true });
  writeFileSync(path.join(agents, "qa-assist", "SKILL.md"), "---\nname: someone-elses-skill\n---\n");
  const r = run(repo, ["install-skill", "--project"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const dir of [claude, agents]) assert.match(readFileSync(path.join(dir, "qagaze", "SKILL.md"), "utf8"), /^name: qagaze$/m);
  assert.ok(!existsSync(path.join(claude, "qa-assist")), "our old skill is gone");
  assert.ok(existsSync(path.join(agents, "qa-assist", "SKILL.md")), "a different skill in a qa-assist folder stays");
  assert.match(r.stdout, /removed .*\.claude\/skills\/qa-assist \(the skill's old name\)/);
});
