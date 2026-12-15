import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterBlocker, listFlows, orderFlows, parseDuration, parseFrontMatter, stampScript } from "../src/flows.mjs";
import { restartPlan } from "../src/app.mjs";
import { scrubDir } from "../src/scrub.mjs";
import { validateJudgments } from "../src/report.mjs";
import { durationMs } from "../src/run.mjs";
import { lineTail, qaEventFromLogLine, stepLine } from "../src/live.mjs";
import { extractTitle, isLocal, parseLsof, parseSs } from "../src/discover.mjs";
import { displayCheck, loadConfig, parseEnvFile, resolveHeaded, secretValues } from "../src/util.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qa-assist.mjs");

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "qa-assist-test-"));

test("front matter", () => {
  const { meta, body } = parseFrontMatter("---\nid: a\ntags: [x, y]\ntitle: 'Hi'\n---\n## Steps\n");
  assert.deepEqual(meta, { id: "a", tags: ["x", "y"], title: "Hi" });
  assert.equal(body, "## Steps\n");
  const c = parseFrontMatter("---\nafter: [deck]   # run after deck\ntitle: Fix issue #12\ntimeout: 25m # limit\n---\n").meta;
  assert.deepEqual(c, { after: ["deck"], title: "Fix issue #12", timeout: "25m" });
});

test("flow states: missing, unstamped, ok, stale", () => {
  const qa = tmp();
  mkdirSync(path.join(qa, "flows"));
  mkdirSync(path.join(qa, "scripts"));
  writeFileSync(path.join(qa, "flows", "a.md"), "---\nid: a\n---\nsteps");
  writeFileSync(path.join(qa, "flows", "b.md"), "---\nid: b\n---\nsteps");
  writeFileSync(path.join(qa, "flows", "_template.md"), "ignored");
  writeFileSync(path.join(qa, "scripts", "a.k6.js"), "export default 1;\n");
  let flows = listFlows(qa);
  assert.deepEqual(flows.map((f) => [f.id, f.state]), [["a", "unstamped"], ["b", "missing-script"]]);
  stampScript(flows[0]);
  assert.equal(listFlows(qa)[0].state, "ok");
  stampScript(listFlows(qa)[0]); // idempotent: one header line
  assert.equal(readFileSync(path.join(qa, "scripts", "a.k6.js"), "utf8").match(/qa-assist flow:/g).length, 1);
  writeFileSync(path.join(qa, "flows", "a.md"), "---\nid: a\n---\nsteps changed");
  assert.equal(listFlows(qa)[0].state, "stale");
});

test("env parsing and secret selection", () => {
  const dir = tmp();
  const p = path.join(dir, ".env.qa");
  writeFileSync(p, "QA_USER=me@x.test\nQA_PASSWORD='hunter2hunter2'\nexport QA_API_KEY=abc123456 # comment\nQA_FLAG=1\n");
  const env = parseEnvFile(p);
  assert.equal(env.QA_PASSWORD, "hunter2hunter2");
  assert.equal(env.QA_API_KEY, "abc123456");
  assert.deepEqual(secretValues(env, { redactEnv: [] }).sort(), ["abc123456", "hunter2hunter2"]);
});

test("scrub redacts secrets and token shapes", () => {
  const dir = tmp();
  writeFileSync(path.join(dir, "a.json"), JSON.stringify({ p: "hunter2hunter2", k: "sk-abcdefghijklmnopqrstuv", h: "Bearer abcdefghijklmnopqrstuvwxyz" }));
  writeFileSync(path.join(dir, "b.png"), "hunter2hunter2"); // binary: untouched
  const r = scrubDir(dir, ["hunter2hunter2"]);
  const out = readFileSync(path.join(dir, "a.json"), "utf8");
  assert.ok(!out.includes("hunter2") && !out.includes("sk-abc") && !out.includes("abcdefghijklmnopqrstuvwxyz"));
  assert.ok(out.includes("Bearer [REDACTED]"));
  assert.equal(r.files, 1);
});

test("judgments: refuses pass on a red gate, checks references", () => {
  const dir = tmp();
  mkdirSync(path.join(dir, "screens"));
  writeFileSync(path.join(dir, "screens", "s.png"), "x");
  const results = { gate: { status: "failed" }, flows: [{ id: "f", status: "failed", steps: [{ index: 1, name: "s", status: "failed", screenshot: "screens/s.png" }] }] };
  const bad = validateJudgments({ verdict: "pass", summary: "ok", steps: [], findings: [] }, results, dir);
  assert.ok(bad.errors.some((e) => e.includes("gate failed")));
  assert.ok(bad.warnings.some((w) => w.includes("has no finding")));
  const good = validateJudgments(
    { verdict: "fail", summary: "Broken.", steps: [{ flow: "f", step: 1, verdict: "fail" }],
      findings: [{ severity: "blocker", category: "product-bug", source: "check", title: "t", flow: "f", step: 1, evidence: ["screens/s.png"] }] },
    results, dir);
  assert.deepEqual(good, { errors: [], warnings: [] });
  const refs = validateJudgments({ verdict: "fail", summary: "x", steps: [{ flow: "f", step: 9, verdict: "ok" }],
    findings: [{ severity: "major", category: "visual", source: "agent", title: "t", flow: "nope", evidence: ["missing.png"] }] }, results, dir);
  assert.equal(refs.errors.length, 3);
});

test("durations", () => {
  assert.equal(durationMs("90s"), 90_000);
  assert.equal(durationMs("2m"), 120_000);
  assert.equal(durationMs("garbage"), 600_000);
});

test("discover: ss output", () => {
  const out = [
    "LISTEN 0      4096   127.0.0.53%lo:53        0.0.0.0:*",
    "LISTEN 0      511          0.0.0.0:3000      0.0.0.0:*    users:((\"node\",pid=4242,fd=21))",
    "LISTEN 0      511             [::]:3000         [::]:*",
    "LISTEN 0      4096               *:8080            *:*",
    "LISTEN 0      128            [::1]:5432         [::]:*",
    "garbage line",
    "",
  ].join("\n");
  assert.deepEqual(parseSs(out), [
    { host: "127.0.0.53", port: 53, process: null },
    { host: "0.0.0.0", port: 3000, process: "node" },
    { host: "::1", port: 5432, process: null },
    { host: "*", port: 8080, process: null },
  ]);
});

test("discover: lsof output", () => {
  const out = [
    "COMMAND     PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME",
    "node      12345 me     23u  IPv6 0x1234567890abcdef      0t0  TCP *:3000 (LISTEN)",
    "node      12345 me     24u  IPv4 0x1234567890abcdee      0t0  TCP 127.0.0.1:3000 (LISTEN)",
    "com.docke   678 me     45u  IPv4 0x1234567890abcdea      0t0  TCP 127.0.0.1:5432 (LISTEN)",
    "Python      901 me      4u  IPv6 0x1234567890abcde0      0t0  TCP [::1]:8000 (LISTEN)",
  ].join("\n");
  assert.deepEqual(parseLsof(out), [
    { host: "*", port: 3000, process: "node" },
    { host: "127.0.0.1", port: 5432, process: "com.docke" },
    { host: "::1", port: 8000, process: "Python" },
  ]);
  assert.ok(isLocal("*") && isLocal("::") && isLocal("127.0.0.53") && !isLocal("192.168.1.5"));
});

test("discover: page title", () => {
  assert.equal(extractTitle("<html><head><TITLE data-x=1>\n  Acme &amp; Co &#8211; Sign in\n</TITLE>"), "Acme & Co – Sign in");
  assert.equal(extractTitle("<title></title>"), null);
  assert.equal(extractTitle("no title here"), null);
  assert.equal(extractTitle(undefined), null);
  assert.equal(extractTitle(`<title>${"x".repeat(200)}</title>`).length, 80);
});

test("headed: --headless > --headed > QA_HEADED > browser.headed; load is always headless", () => {
  const on = { browser: { headed: true } };
  const off = { browser: { headed: false } };
  assert.equal(resolveHeaded({ config: off, env: {} }), false);
  assert.equal(resolveHeaded({ config: on, env: {} }), true);
  assert.equal(resolveHeaded({ config: {}, env: {} }), false); // no key: headless
  assert.equal(resolveHeaded({ config: on, env: {}, args: { headless: true } }), false);
  assert.equal(resolveHeaded({ config: off, env: {}, args: { headed: true } }), true);
  assert.equal(resolveHeaded({ config: off, env: { QA_HEADED: "1" } }), true);
  assert.equal(resolveHeaded({ config: on, env: { QA_HEADED: "0" } }), false);
  assert.equal(resolveHeaded({ config: off, env: {}, envFile: { QA_HEADED: "true" } }), true);
  assert.equal(resolveHeaded({ config: off, env: { QA_HEADED: "0" }, envFile: { QA_HEADED: "1" } }), false); // shell wins
  assert.equal(resolveHeaded({ config: on, env: { QA_HEADED: "" } }), true); // empty: ignored
  assert.equal(resolveHeaded({ config: on, env: { QA_HEADED: "1" }, args: { headed: true }, mode: "load" }), false);
});

test("config: browser.headed defaults to false, template sets it", () => {
  const dir = tmp();
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ browser: { viewport: { width: 800, height: 600 } } }));
  assert.equal(loadConfig(dir).browser.headed, false);
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ browser: { headed: true } }));
  assert.equal(loadConfig(dir).browser.headed, true);
  const tpl = JSON.parse(readFileSync(path.join(here, "..", "templates", "qa-assist", "qa.config.json"), "utf8"));
  assert.equal(tpl.browser.headed, false);
});

test("display check: Linux needs DISPLAY; finds the Xwayland auth file", () => {
  assert.equal(displayCheck({ platform: "darwin", env: {} }).ok, true);
  const run = tmp();
  const none = displayCheck({ platform: "linux", env: { XDG_RUNTIME_DIR: run } });
  assert.equal(none.ok, false);
  assert.match(none.fix, /DISPLAY=:0/);
  assert.match(none.fix, /mutter-Xwaylandauth/); // generic hint when no file was found
  assert.deepEqual(none.env, {});

  const older = path.join(run, ".mutter-Xwaylandauth.AAAAAA");
  const newer = path.join(run, ".mutter-Xwaylandauth.BBBBBB");
  writeFileSync(older, "x");
  writeFileSync(newer, "x");
  utimesSync(older, new Date(1000), new Date(1000));
  const noDisplay = displayCheck({ platform: "linux", env: { XDG_RUNTIME_DIR: run } });
  assert.equal(noDisplay.ok, false);
  assert.ok(noDisplay.fix.includes(`XAUTHORITY=${newer}`));

  const auto = displayCheck({ platform: "linux", env: { DISPLAY: ":0", XDG_RUNTIME_DIR: run } });
  assert.equal(auto.ok, true);
  assert.deepEqual(auto.env, { XAUTHORITY: newer });
  assert.match(auto.message, /auto-detected/);

  const set = displayCheck({ platform: "linux", env: { DISPLAY: ":0", XAUTHORITY: "/home/me/.Xauthority", XDG_RUNTIME_DIR: run } });
  assert.equal(set.ok, true);
  assert.deepEqual(set.env, {}); // never overrides the user's XAUTHORITY
});

test("cli: run rejects --headed with --headless; doctor warns about a missing display", () => {
  const repo = tmp();
  const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });
  assert.equal(cli(["init", "--dir", repo]).status, 0);
  const both = cli(["run", "--headed", "--headless"]);
  assert.equal(both.status, 2, both.stdout + both.stderr);
  assert.match(both.stderr, /--headed and --headless/);

  const cfgPath = path.join(repo, "qa-assist", "qa.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.app.baseUrl = "http://127.0.0.1:9"; // nothing listens: fast
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const env = { DISPLAY: "", XAUTHORITY: "", QA_HEADED: "", XDG_RUNTIME_DIR: tmp() };
  assert.match(cli(["doctor"], env).stdout, /browser headless \(qa\.config\.json browser\.headed/);
  cfg.browser.headed = true;
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const out = cli(["doctor"], env).stdout;
  if (process.platform === "linux") assert.match(out, /headed browser but no DISPLAY.*Fix: set DISPLAY=:0/);
  else assert.match(out, /browser headed/);
  assert.match(cli(["doctor"], { ...env, QA_HEADED: "0" }).stdout, /browser headless \(QA_HEADED/);
});

test("playbook and skill: ask once, no staged checkpoints", () => {
  const agents = readFileSync(path.join(here, "..", "templates", "qa-assist", "AGENTS.md"), "utf8");
  const skill = readFileSync(path.join(here, "..", "skills", "qa-assist", "SKILL.md"), "utf8");
  for (const doc of [agents, skill]) {
    assert.doesNotMatch(doc, /\*\*Checkpoint/);
    assert.doesNotMatch(doc, /waiting at a checkpoint|wait for an OK|localhost ports, OK\?/);
    assert.match(doc, /browser\.headed/);
    assert.match(doc, /one message|\*\*one\*\* message/i);
  }
  assert.match(agents, /Finish every flow/);
  assert.match(agents, /shall I continue/); // named as forbidden
});

const fl = (id, after = [], extra = {}) => ({ id, title: id, tags: [], requires: [], after, restart: null, timeout: null, ...extra });
const ids = (flows) => flows.map((f) => f.id);

test("after: topological run order, ties by id", () => {
  assert.deepEqual(ids(orderFlows([fl("c"), fl("b"), fl("a")])), ["a", "b", "c"]); // no after: by id
  // deck waits for model; export waits for deck; z-other and a-smoke are independent.
  const flows = [fl("export", ["deck"]), fl("z-other"), fl("deck", ["model"]), fl("model"), fl("a-smoke")];
  assert.deepEqual(ids(orderFlows(flows)), ["a-smoke", "model", "deck", "export", "z-other"]);
  // Two flows after the same one: both follow it, in id order.
  assert.deepEqual(ids(orderFlows([fl("y", ["base"]), fl("x", ["base"]), fl("base")])), ["base", "x", "y"]);
  assert.deepEqual(ids(orderFlows([fl("d", ["b", "c"]), fl("c", ["a"]), fl("b", ["a"]), fl("a")])), ["a", "b", "c", "d"]);
});

test("after: cycles and unknown ids are clear errors", () => {
  assert.throws(() => orderFlows([fl("a", ["b"]), fl("b", ["c"]), fl("c", ["a"]), fl("d")]), /cycle through `after`: a → b → c → a/);
  assert.throws(() => orderFlows([fl("a", ["a"])]), /a: after: lists itself/);
  assert.throws(() => orderFlows([fl("a", ["nope"]), fl("b", ["gone"])]), (e) => e.message.includes('a: after: unknown flow id "nope"') && e.message.includes('b: after: unknown flow id "gone"'));
});

test("after: a flow is skipped when an earlier flow it needs failed, errored, was skipped or didn't run", () => {
  const f = fl("export", ["model", "deck"]);
  assert.equal(afterBlocker(f, new Map([["model", "passed"], ["deck", "passed"]])), null);
  assert.equal(afterBlocker(f, new Map([["model", "passed"], ["deck", "failed"]])), "after deck failed");
  assert.equal(afterBlocker(f, new Map([["model", "error"]])), "after model failed (error)");
  assert.equal(afterBlocker(f, new Map([["model", "skipped"]])), "after model failed (skipped)");
  assert.equal(afterBlocker(f, new Map([["model", "not run: missing-script"]])), "after model failed (not run: missing-script)");
  assert.equal(afterBlocker(f, new Map([["model", "stopped"]])), "after model was stopped");
  assert.equal(afterBlocker(f, new Map()), null); // left out by --only / --tag: runs anyway
});

test("restart: before uses app.restart, else app.stop + app.start, else a clear error", () => {
  const app = (a) => ({ app: { restart: "", stop: "", start: "", ...a } });
  const RESTART = "./restart-web.sh";
  assert.deepEqual(restartPlan(app({ restart: RESTART, stop: "x", start: "y" })), { how: "app.restart", commands: [RESTART] });
  assert.deepEqual(restartPlan(app({ stop: "./stop.sh", start: "npm run dev" })), { how: "app.stop + app.start", commands: ["./stop.sh", "npm run dev"] });
  assert.throws(() => restartPlan(app({}), "deck"), /flow deck has `restart: before`, but qa.config.json has no app.restart and no app.stop \+ app.start/);
  assert.throws(() => restartPlan(app({ start: "npm run dev" }), "deck"), /no app.restart and no app.stop \(/);
  assert.throws(() => restartPlan(app({ stop: "./stop.sh" }), "deck"), /no app.restart and no app.start \(/);
  const tpl = loadConfig(path.join(here, "..", "templates", "qa-assist"));
  assert.equal(tpl.app.restart, ""); // in the template, empty = not used
});

test("per-flow front matter: timeout, restart, after", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration(" 1.5h "), 5_400_000);
  assert.equal(parseDuration("500ms"), 500);
  assert.equal(parseDuration("15 minutes"), null);
  assert.equal(parseDuration(undefined), null);
  const qa = tmp();
  mkdirSync(path.join(qa, "flows"));
  writeFileSync(path.join(qa, "flows", "deck.md"), "---\nid: deck\nafter: [model]\nrestart: before\ntimeout: 25m\n---\nsteps");
  writeFileSync(path.join(qa, "flows", "model.md"), "---\nid: model\nafter: \n---\nsteps");
  const [deck, model] = listFlows(qa);
  assert.deepEqual([deck.after, deck.restart, deck.timeout], [["model"], "before", "25m"]);
  assert.deepEqual([model.after, model.restart, model.timeout], [[], null, null]); // falls back to flowTimeout
  assert.deepEqual(ids(orderFlows([deck, model])), ["model", "deck"]);
  writeFileSync(path.join(qa, "flows", "deck.md"), "---\nid: deck\nrestart: after\ntimeout: 25 min\n---\nsteps");
  assert.throws(() => orderFlows(listFlows(qa)), (e) => /deck: restart: "after"/.test(e.message) && /deck: timeout: "25 min"/.test(e.message));
});

test("cli: flows lists in run order with after; a cycle exits 2", () => {
  const repo = tmp();
  const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  assert.equal(cli(["init", "--dir", repo]).status, 0);
  const flows = path.join(repo, "qa-assist", "flows");
  writeFileSync(path.join(flows, "a-export.md"), "---\nid: a-export\nafter: [b-deck]\ntimeout: 20m\n---\n");
  writeFileSync(path.join(flows, "b-deck.md"), "---\nid: b-deck\nrestart: before\n---\n");
  const out = cli(["flows"]);
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.split("\n").filter((l) => /^[a-z]/.test(l));
  assert.deepEqual(lines.map((l) => l.split(/\s+/)[0]), ["b-deck", "a-export"]);
  assert.match(lines[0], /restart before/);
  assert.match(lines[1], /after b-deck · timeout 20m/);
  const json = JSON.parse(cli(["flows", "--json"]).stdout);
  assert.deepEqual(json.map((f) => [f.id, f.after, f.restart, f.timeout]), [["b-deck", [], "before", null], ["a-export", ["b-deck"], null, "20m"]]);
  writeFileSync(path.join(flows, "b-deck.md"), "---\nid: b-deck\nafter: [a-export]\n---\n");
  const cyc = cli(["flows"]);
  assert.equal(cyc.status, 2);
  assert.match(cyc.stderr, /cycle through `after`: a-export → b-deck → a-export/);
});

test("docs: flows are whole journeys; template documents after, restart, timeout", () => {
  const skill = readFileSync(path.join(here, "..", "skills", "qa-assist", "SKILL.md"), "utf8");
  const guide = readFileSync(path.join(here, "..", "docs", "GUIDE.md"), "utf8");
  const tpl = readFileSync(path.join(here, "..", "templates", "qa-assist", "flows", "_template.md"), "utf8");
  const agents = readFileSync(path.join(here, "..", "templates", "qa-assist", "AGENTS.md"), "utf8");
  for (const doc of [skill, guide, tpl, agents]) assert.match(doc, /newest X|newest deck/);
  assert.match(agents, /Review the flow set first/);
  for (const key of ["after:", "restart: before", "timeout:"]) for (const doc of [guide, tpl]) assert.ok(doc.includes(key), key);
  assert.equal(parseFrontMatter(tpl).meta.after, undefined); // documented as comments, not set
});

test("judgments: a stopped run can't pass", () => {
  const results = { gate: { status: "stopped" }, flows: [{ id: "f", status: "stopped", steps: [] }] };
  const j = validateJudgments({ verdict: "pass", summary: "ok", steps: [], findings: [] }, results, tmp());
  assert.ok(j.errors.some((e) => e.includes("stopped")));
  assert.deepEqual(validateJudgments({ verdict: "inconclusive", summary: "Stopped.", steps: [], findings: [] }, results, tmp()).errors, []);
});

test("live: tail returns whole lines only; QA_EVENT parsing; step lines", () => {
  const f = path.join(tmp(), "k6.json.log");
  const tail = lineTail(f);
  assert.deepEqual(tail.poll(), []); // file not there yet
  writeFileSync(f, '{"msg":"a"}\n{"msg":"QA_EV');
  assert.deepEqual(tail.poll(), ['{"msg":"a"}']);
  writeFileSync(f, '{"msg":"a"}\n{"msg":"QA_EVENT {\\"type\\":\\"note\\"}"}\n{"msg":"tail"}');
  const lines = tail.poll();
  assert.deepEqual(lines.map(qaEventFromLogLine), [{ type: "note" }]);
  assert.deepEqual(tail.flush(), ['{"msg":"tail"}']);
  assert.equal(qaEventFromLogLine('{"msg":"hello"}'), null);
  assert.equal(qaEventFromLogLine("not json"), null);
  assert.equal(stepLine({ index: 3, name: "open settings", status: "passed", ms: 2100 }, { color: false }), "  ✓ 03 open settings 2.1s");
  assert.equal(stepLine({ index: 5, name: "save", status: "failed", ms: 1000, error: "no button\nstack" }, { color: false }), "  ✗ 05 save 1.0s  no button");
});

test("docs: watch a script while it runs (fail-fast, watch, stop)", () => {
  const root = path.join(here, "..");
  for (const rel of ["skills/qa-assist/SKILL.md", "docs/GUIDE.md", "README.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8");
    for (const s of ["--fail-fast", "qa-assist watch latest", "--follow", "qa-assist stop latest"]) assert.ok(doc.includes(s), `${rel}: ${s}`);
  }
  const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" }).stdout;
  assert.match(help, /watch \[run\]/);
  assert.match(help, /stop \[run\]/);
});
