// qa-assist 0.6 moved from k6 to Playwright: legacy k6 scripts, `update` replacing lib/qa.js, doctor
// without k6. None of these launch a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listFlows, stampScript } from "../src/flows.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qa-assist.mjs");
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "qa-assist-legacy-"));
const ENV = { ...process.env, NO_COLOR: "1", QA_HEADED: "" };
const cliSync = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: ENV });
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

const K6 = `// qa-assist flow: old spec:none\nimport { flow, step } from "../lib/qa.js";\nexport default flow("old", async () => { await step("1. open", async () => {}); });\n`;
const SPEC = (id) => `---\nid: ${id}\n---\n## Steps\n1. open\n`;
const FLOW = `import { flow, step } from "../lib/qa.mjs";\nexport default flow("x", async () => { await step("1. open", async () => {}); });\n`;

/** A repo with qa-assist init'ed: `old` has only a k6 script, `both` has both, `fresh` has a .flow.mjs. */
function repoWithLegacy() {
  const repo = tmp();
  assert.equal(cliSync(repo, ["init", "--dir", repo]).status, 0);
  const qa = path.join(repo, "qa-assist");
  for (const id of ["old", "both", "fresh"]) writeFileSync(path.join(qa, "flows", `${id}.md`), SPEC(id));
  writeFileSync(path.join(qa, "scripts", "old.k6.js"), K6);
  writeFileSync(path.join(qa, "scripts", "both.k6.js"), K6.replace("flow: old", "flow: both"));
  writeFileSync(path.join(qa, "scripts", "both.flow.mjs"), FLOW);
  writeFileSync(path.join(qa, "scripts", "fresh.flow.mjs"), FLOW);
  return { repo, qa };
}

test("legacy k6: a .k6.js without a .flow.mjs is legacy-k6; with one, the .flow.mjs wins", () => {
  const { qa } = repoWithLegacy();
  const flows = Object.fromEntries(listFlows(qa).map((f) => [f.id, f]));
  assert.equal(flows.old.state, "legacy-k6");
  assert.equal(flows.old.script, null);
  assert.equal(path.basename(flows.old.k6Script), "old.k6.js");
  assert.equal(flows.both.state, "unstamped");
  assert.equal(path.basename(flows.both.script), "both.flow.mjs");
  assert.equal(path.basename(flows.both.ignoredK6), "both.k6.js");
  // A k6 script with no spec still shows up (as legacy-k6, not no-spec).
  writeFileSync(path.join(qa, "scripts", "orphan.k6.js"), "export default function () {}\n");
  assert.equal(listFlows(qa).find((f) => f.id === "orphan").state, "legacy-k6");
  assert.throws(() => stampScript(flows.old), /scripts\/old\.k6\.js is a k6 script.*rewrite it as scripts\/old\.flow\.mjs/);
});

test("cli: flows and flows --json show legacy-k6 and the ignored k6 file", () => {
  const { repo } = repoWithLegacy();
  const listed = cliSync(repo, ["flows"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^old\s+legacy-k6/m);
  assert.match(listed.stdout, /- k6 script, rebuild for Playwright: QA runs skip it/);
  assert.match(listed.stdout, /- scripts\/both\.k6\.js ignored: scripts\/both\.flow\.mjs is used; delete the k6 file/);
  const json = Object.fromEntries(JSON.parse(cliSync(repo, ["flows", "--json"]).stdout).map((f) => [f.id, f]));
  assert.equal(json.old.state, "legacy-k6");
  assert.equal(json.old.k6Script, "scripts/old.k6.js");
  assert.equal(json.old.script, null);
  assert.equal(json.both.ignoredK6, "scripts/both.k6.js");
  assert.equal(json.fresh.k6Script, null);
});

test("cli: stamp works on .flow.mjs only and says how to convert a k6 one", () => {
  const { repo, qa } = repoWithLegacy();
  const one = cliSync(repo, ["stamp", "old"]);
  assert.equal(one.status, 1, one.stdout + one.stderr);
  assert.match(one.stderr, /old: not stamped: scripts\/old\.k6\.js is a k6 script from qa-assist < 0\.6; rewrite it as scripts\/old\.flow\.mjs/);
  assert.doesNotMatch(one.stderr, /One step\(\) per numbered spec step/);
  assert.equal(readFileSync(path.join(qa, "scripts", "old.k6.js"), "utf8"), K6, "the k6 script is left alone");
  const all = cliSync(repo, ["stamp", "--all"]);
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.match(all.stdout, /qa-assist flow: both spec:/);
  assert.match(all.stderr, /not stamped: old \(only a \.k6\.js script/);
  assert.match(readFileSync(path.join(qa, "scripts", "both.flow.mjs"), "utf8"), /^\/\/ qa-assist flow: both spec:[0-9a-f]{12}$/m);
  assert.equal(readFileSync(path.join(qa, "scripts", "both.k6.js"), "utf8"), K6.replace("flow: old", "flow: both"));
});

test("cli: run skips legacy-k6 with its reason, --only refuses it, --strict fails it", async (t) => {
  const { repo, qa } = repoWithLegacy();
  const server = http.createServer((req, res) => res.end("ok")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const cfgPath = path.join(qa, "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app.baseUrl = `http://127.0.0.1:${server.address().port}`;
  cfg.browser.executablePath = process.execPath; // must exist; no flow launches it here
  writeFileSync(cfgPath, JSON.stringify(cfg));

  const only = await cliAsync(repo, ["run", "--only", "old"]);
  assert.equal(only.status, 2, only.stdout + only.stderr);
  assert.match(only.stderr, /old: k6 script, rebuild for Playwright: scripts\/old\.k6\.js is a k6 script/);
  assert.ok(!existsSync(path.join(qa, "reports", "latest")), "refused before a run dir exists");

  // Only legacy-k6 / unbuilt flows selected: everything is skipped, nothing fails.
  const run = await cliAsync(repo, ["run", "--only", "old,both"]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /skip: old: k6 script, rebuild for Playwright \(legacy-k6\)/);
  assert.match(run.stdout, /Not built: both, old\./);
  const runDir = path.join(qa, "reports", readlinkSync(path.join(qa, "reports", "latest")));
  const r = JSON.parse(readFileSync(path.join(runDir, "results.json"), "utf8"));
  const old = r.flows.find((f) => f.id === "old");
  assert.equal(old.status, "skipped");
  assert.equal(old.error, "k6 script, rebuild for Playwright");
  assert.deepEqual(r.run.notBuilt.sort(), ["both", "old"]);
  assert.match(readFileSync(path.join(runDir, "summary.md"), "utf8"), /Not built: .*old/);

  const strict = await cliAsync(repo, ["run", "--only", "old,both", "--strict"]);
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  assert.match(strict.stdout, /error: old: k6 script, rebuild for Playwright \(legacy-k6\); fails the gate \(--strict\)/);
});

test("cli: update replaces lib/qa.js with lib/qa.mjs", () => {
  const { repo, qa } = repoWithLegacy();
  writeFileSync(path.join(qa, "lib", "qa.js"), "// k6 runtime\n");
  writeFileSync(path.join(qa, "lib", "qa.mjs"), "// old\n");
  const doc = cliSync(repo, ["doctor"]).stdout;
  assert.match(doc, /lib\/qa\.js is the k6 runtime from qa-assist < 0\.6: run `qa-assist update`/);
  const up = cliSync(repo, ["update"]);
  assert.equal(up.status, 0, up.stderr);
  assert.match(up.stdout, /↻ lib\/qa\.mjs/);
  assert.match(up.stdout, /- lib\/qa\.js/);
  assert.match(up.stdout, /1 flow\(s\) still have only a k6 script \(old\)/);
  assert.ok(!existsSync(path.join(qa, "lib", "qa.js")));
  assert.equal(readFileSync(path.join(qa, "lib", "qa.mjs"), "utf8"), readFileSync(path.join(here, "..", "runtime", "qa.mjs"), "utf8"));
  // init copies it too, and never writes lib/qa.js.
  const fresh = tmp();
  assert.equal(cliSync(fresh, ["init", "--dir", fresh]).status, 0);
  assert.ok(existsSync(path.join(fresh, "qa-assist", "lib", "qa.mjs")));
  assert.ok(!existsSync(path.join(fresh, "qa-assist", "lib", "qa.js")));
});

test("cli: doctor checks node, Playwright and a browser, not k6; warns on legacy-k6 flows", () => {
  const { repo, qa } = repoWithLegacy();
  const cfgPath = path.join(qa, "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app.baseUrl = "http://127.0.0.1:9"; // nothing listens: fast
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const out = cliSync(repo, ["doctor"]).stdout;
  assert.match(out, /✓ node \d+\./);
  assert.match(out, /✓ playwright \d+\.\d+\.\d+/);
  assert.match(out, /browser /);
  assert.doesNotMatch(out, /k6 (v|not found|\d)/i);
  assert.match(out, /! flow old: k6 script, rebuild for Playwright \(QA runs skip it\): scripts\/old\.k6\.js/);
  assert.match(out, /! flow both: scripts\/both\.k6\.js is ignored \(scripts\/both\.flow\.mjs is used\); delete it/);
  // A missing browser path is a failure with a fix.
  cfg.browser.executablePath = path.join(tmp(), "no-chrome");
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.match(cliSync(repo, ["doctor"]).stdout, /✗ browser\.executablePath in qa\.config\.json doesn't exist/);
});

test("templates, help and install.sh: no k6, no load mode", () => {
  const root = path.join(here, "..");
  const cfg = JSON.parse(readFileSync(path.join(root, "templates", "qa-assist", "qa.config.json"), "utf8"));
  assert.equal(cfg.load, undefined);
  for (const rel of ["install.sh", "templates/qa-assist/README.md", "templates/qa-assist/.env.qa.example", "templates/qa-assist/flows/_template.md", "templates/qa-assist/_gitignore"])
    assert.doesNotMatch(readFileSync(path.join(root, rel), "utf8"), /\bk6\b/i, rel);
  const install = readFileSync(path.join(root, "install.sh"), "utf8");
  assert.match(install, /npx -y "playwright@\$\{PW_VERSION/);
  assert.match(install, /install chromium/);
  assert.doesNotMatch(spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" }).stdout, /lib\/qa\.js|(?<!legacy-)\bk6\b/);
});
