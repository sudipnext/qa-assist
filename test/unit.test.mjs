import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, statSync, symlinkSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterBlocker, checkFlows, checkTrace, leftOutFlows, listFlows, missingEnv, orderFlows, parseDuration, parseFrontMatter, scriptSteps, specSteps, stampScript } from "../src/flows.mjs";
import { restartPlan } from "../src/app.mjs";
import { readZip, scrubDir, scrubZip, writeZip } from "../src/scrub.mjs";
import { validateJudgments } from "../src/report.mjs";
import { fingerprint, fingerprintText, formatBug, normalizeText, parseBug, refreshEvidence } from "../src/knowledge.mjs";
import { durationMs, gitState } from "../src/run.mjs";
import { lineTail, LiveLog, qaEventFromLogLine, stepLine } from "../src/live.mjs";
import { discover, extractTitle, isLocal, parseLsof, parseSs } from "../src/discover.mjs";
import { consoleText, displayCheck, errorText, git, loadConfig, parseArgs, parseEnvFile, resolveHeaded, secretValues, shortError, shq, UsageError, writeFileSafe } from "../src/util.mjs";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import "./helpers.mjs"; // its temp folder

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qagaze.mjs");

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "qagaze-test-"));

test("front matter", () => {
  const { meta, body } = parseFrontMatter("---\nid: a\ntags: [x, y]\ntitle: 'Hi'\n---\n## Steps\n");
  assert.deepEqual(meta, { id: "a", tags: ["x", "y"], title: "Hi" });
  assert.equal(body, "## Steps\n");
  const c = parseFrontMatter("---\nafter: [deck]   # run after deck\ntitle: Fix issue #12\ntimeout: 25m # limit\n---\n").meta;
  assert.deepEqual(c, { after: ["deck"], title: "Fix issue #12", timeout: "25m" });
});

test("front matter: YAML block lists and wrapped lists are read; only quotes around the whole value go", () => {
  const meta = (front) => parseFrontMatter(`---\n${front}\n---\n`).meta;
  assert.deepEqual(meta("after:\n  - login\nrequires:   # names\n- TEST_EMAIL   # the user\n- 'TEST_PASSWORD'\nbudgets:\n  lcpMs: 4000\ntitle: x"), {
    after: ["login"], requires: ["TEST_EMAIL", "TEST_PASSWORD"], budgets: { lcpMs: "4000" }, title: "x",
  });
  assert.deepEqual(meta("requires:\n  [\n    TEST_EMAIL,   # the user\n    TEST_PASSWORD,\n  ]\ntags: [a,\r\n  b]\ntitle: [WIP] Pay"), { requires: ["TEST_EMAIL", "TEST_PASSWORD"], tags: ["a", "b"], title: "[WIP] Pay" });
  assert.equal(meta('title: Rename it to "New name"').title, 'Rename it to "New name"');
  assert.equal(meta(`title: "Save" and "Close"`).title, `"Save" and "Close"`);
  assert.equal(meta(`title: "It's here"`).title, "It's here");
});

test("flow states: missing, unstamped, ok, stale", () => {
  const qa = tmp();
  mkdirSync(path.join(qa, "flows"));
  mkdirSync(path.join(qa, "scripts"));
  writeFileSync(path.join(qa, "flows", "a.md"), "---\nid: a\n---\n## Steps\n1. open");
  writeFileSync(path.join(qa, "flows", "b.md"), "---\nid: b\n---\n## Steps\n1. open");
  writeFileSync(path.join(qa, "flows", "_template.md"), "ignored");
  writeFileSync(path.join(qa, "scripts", "a.flow.mjs"), 'export default async () => { await step("1. open", async () => {}); };\n');
  let flows = listFlows(qa);
  assert.deepEqual(flows.map((f) => [f.id, f.state]), [["a", "unstamped"], ["b", "missing-script"]]);
  stampScript(flows[0]);
  assert.equal(listFlows(qa)[0].state, "ok");
  stampScript(listFlows(qa)[0]); // idempotent: one header line
  assert.equal(readFileSync(path.join(qa, "scripts", "a.flow.mjs"), "utf8").match(/qagaze flow:/g).length, 1);
  writeFileSync(path.join(qa, "flows", "a.md"), "---\nid: a\n---\n## Steps\n1. open it");
  assert.equal(listFlows(qa)[0].state, "stale");
});

/** A qagaze folder with flow specs and scripts: { "<file>": "<text>" }. */
function qaWith(specs, scripts = {}) {
  const qa = tmp();
  for (const [dir, files] of [["flows", specs], ["scripts", scripts]]) {
    mkdirSync(path.join(qa, dir));
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(qa, dir, name), text);
  }
  return qa;
}
const SCRIPT = 'export default flow("a", async () => {\n  await step("1. open", async () => { await expect(page.getByText("Ann")).toBeVisible(); });\n});\n';

test("flow states: a script changed after its stamp is edited; line endings and old stamps aren't an edit", () => {
  const qa = qaWith({ "a.md": "---\nid: a\n---\n## Steps\n1. open\n" }, { "a.flow.mjs": `\n\n${SCRIPT}` });
  const [spec, script] = [path.join(qa, "flows", "a.md"), path.join(qa, "scripts", "a.flow.mjs")];
  const state = () => listFlows(qa)[0].state;
  stampScript(listFlows(qa)[0]);
  assert.equal(state(), "ok");
  const stamped = readFileSync(script, "utf8");
  // A Windows checkout (autocrlf) of both files is the same flow.
  for (const f of [spec, script]) writeFileSync(f, readFileSync(f, "utf8").replace(/\n/g, "\r\n"));
  assert.equal(state(), "ok");
  // Same steps, one check fewer: not the script that was stamped.
  const weaker = stamped.replace('await expect(page.getByText("Ann")).toBeVisible();', "");
  writeFileSync(script, weaker);
  assert.equal(state(), "edited");
  stampScript(listFlows(qa)[0]);
  assert.equal(state(), "ok");
  // A stamp from before the script's hash was in it can't tell, so it stays good.
  writeFileSync(script, weaker.replace(/ script:[0-9a-f]{12}/, ""));
  assert.equal(state(), "ok");
});

test("flow files: a byte order mark doesn't hide the front matter", () => {
  const spec = "---\nid: a\ndata: setup\n---\n## Steps\n1. open\n";
  const [plain, bom] = [spec, `\uFEFF${spec}`].map((text) => listFlows(qaWith({ "a.md": text }))[0]);
  assert.equal(bom.data, "setup");
  assert.deepEqual(bom.specSteps, [{ n: 1, text: "open" }]);
  assert.equal(bom.specHash, plain.specHash);
});

test("flow ids: spaces work; a slash and two flows with one id are refused by name", () => {
  const spec = (id) => `---\nid: ${id}\n---\n## Steps\n1. open\n`;
  let qa = qaWith({ "Create project.md": "## Steps\n1. open\n" }, { "Create project.flow.mjs": SCRIPT });
  for (let i = 0; i < 2; i++) stampScript(listFlows(qa)[0]);
  assert.deepEqual(listFlows(qa).map((f) => [f.id, f.state]), [["Create project", "ok"]]);
  assert.equal(readFileSync(path.join(qa, "scripts", "Create project.flow.mjs"), "utf8").match(/qagaze flow:/g).length, 1);
  assert.doesNotThrow(() => checkFlows(listFlows(qa)));

  qa = qaWith({ "users.md": spec("admin/users") }, { "admin,copy.flow.mjs": SCRIPT });
  assert.throws(() => checkFlows(listFlows(qa)), (e) => e instanceof UsageError && /admin\/users: flow id: letters/.test(e.message) && !e.message.includes("admin,copy"));

  qa = qaWith({ "checkout-guest.md": spec("checkout"), "checkout-member.md": spec("checkout") });
  assert.throws(() => checkFlows(listFlows(qa)), /checkout: flows\/checkout-guest\.md and flows\/checkout-member\.md have the same id/);
});

test("what a run leaves out: one reason per flow, in order, and the flows that wait for them", () => {
  const names = ["QAGAZE_T_A", "QAGAZE_T_B", "QAGAZE_T_C"];
  const flow = { requires: names };
  process.env.QAGAZE_T_B = "from the shell";
  try {
    assert.deepEqual(missingEnv(flow, {}), ["QAGAZE_T_A", "QAGAZE_T_C"]);
    assert.deepEqual(missingEnv(flow, { QAGAZE_T_A: "x", QAGAZE_T_B: "", QAGAZE_T_C: "" }), ["QAGAZE_T_C"]);
    assert.deepEqual(missingEnv(flow, { QAGAZE_T_A: "x" }, { QAGAZE_T_C: "from --env" }), []);
  } finally {
    delete process.env.QAGAZE_T_B;
  }
  const f = (id, more) => ({ ...fl(id), state: "ok", data: "read", spec: `${id}.md`, script: `${id}.flow.mjs`, ...more });
  const flows = [
    f("off", { state: "stale" }), f("stale", { state: "stale" }), f("edited", { state: "edited" }), f("todo", { state: "missing-script", script: null }), f("orphan", { state: "no-spec", spec: null }),
    f("signup", { data: "setup", requires: ["QAGAZE_T_A"] }), f("reboot", { restart: "before" }), f("pay", { requires: ["QAGAZE_T_A"] }), f("refund", { after: ["pay"] }), f("look"),
  ];
  const config = { disabled: { off: "redesign" }, urlOverride: "https://staging.example.com" };
  const out = (more) => Object.fromEntries([...leftOutFlows(flows, { config, mode: "standard", envFile: {}, ...more })].map(([id, x]) => [id, `${x.kind}: ${x.why}`]));
  assert.deepEqual(out(), {
    off: "disabled: disabled: redesign (qagaze flows --enable off)",
    stale: "unbuilt: spec changed, rebuild",
    edited: "unbuilt: not built",
    todo: "unbuilt: not built",
    orphan: "unbuilt: not built: no flows/orphan.md",
    signup: "mode: mode standard: this flow signs up accounts or seeds/resets data (data: setup); needs mode full",
    reboot: "url: restart: before, but --url points at an app QAGaze doesn't run",
    pay: "env: no value for QAGAZE_T_A (.env.qa, the shell or --env)",
    refund: "after: runs after pay, which won't run",
  });
  // Building runs a script switched off or in any state, but not without a script or a name it needs.
  assert.deepEqual(Object.keys(out({ building: true })), ["todo", "signup", "reboot", "pay", "refund"]);
  // A build pass writes the scripts; without a spec there is nothing to write one from.
  assert.deepEqual(Object.keys(out({ build: true })), ["off", "orphan", "signup", "reboot", "pay", "refund"]);
});

test("env parsing: comments, spaces and quotes the way dotenv reads them", () => {
  const p = path.join(tmp(), ".env.qa");
  writeFileSync(p, ['A="abc" # staging user', "B=   # fill me in", "D=hello   ", "F='x y'   ", 'H="abc"  ', 'I="a#b" # c', "J=abc#def", "K=#hash", "L = spaced ", "M=it's", "N="].join("\r\n"));
  assert.deepEqual(parseEnvFile(p), { A: "abc", B: "", D: "hello", F: "x y", H: "abc", I: "a#b", J: "abc#def", K: "", L: "spaced", M: "it's", N: "" });
});

test("arguments: -h is help, extras and unknown dashes are errors, on/off flags take true or false, a flow list can't be empty", () => {
  const spec = { only: "list", files: "list", json: "bool", title: "string", help: "bool" };
  const parse = (...argv) => parseArgs(argv, spec, { hint: (x) => `did you mean --only ${x.join(",")}?` });
  assert.equal(parse("-h", "whatever").help, true);
  assert.deepEqual(parse("--json", "--only", "a, b", "--title", "-dash"), { _: [], json: true, only: ["a", "b"], title: "-dash" });
  assert.equal(parse("--json=false").json, false);
  assert.equal(parse("--json=true").json, true);
  assert.deepEqual(parse("--files", "").files, []);
  assert.deepEqual(parseArgs(["x"], spec, { max: 1 })._, ["x"]);
  for (const [argv, why] of [
    [["login", "pay"], /unexpected argument: login pay \(did you mean --only login,pay\?\)/],
    [["-x"], /unknown flag -x/],
    [["--json=no"], /--json=no/],
    [["--json", "false"], /unexpected argument: false/],
    [["--only", ""], /--only is empty/],
    [["--only", " , "], /--only is empty/],
  ]) assert.throws(() => parse(...argv), (e) => e instanceof UsageError && why.test(e.message), argv.join(" "));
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
  writeFileSync(path.join(dir, "a.json"), JSON.stringify({ p: "hunter2hunter2", k: "sk-abcdefghijklmnopqrstu4", h: "Bearer abcdefghijklmnopqrstuvwxyz" }));
  writeFileSync(path.join(dir, "b.png"), "hunter2hunter2"); // binary: untouched
  const r = scrubDir(dir, ["hunter2hunter2"]);
  const out = readFileSync(path.join(dir, "a.json"), "utf8");
  assert.ok(!out.includes("hunter2") && !out.includes("sk-abc") && !out.includes("abcdefghijklmnopqrstuvwxyz"));
  assert.ok(out.includes("Bearer [REDACTED]"));
  assert.equal(r.files, 1);
});

test("scrub: secrets inside a trace zip are redacted; images untouched; the zip stays readable", () => {
  const file = path.join(tmp(), "t.zip");
  const pw = "p@ss w0rd!x";
  writeFileSync(file, writeZip([
    { name: "trace.trace", data: Buffer.from(JSON.stringify({ method: "fill", params: { value: pw } }) + "\n") },
    { name: "trace.network", data: Buffer.from(`{"postData":"email=a%40b&password=${encodeURIComponent(pw)}"}`) },
    { name: "resources/abc.dat", data: Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(`x${pw}y`)]) },
    { name: "screencast/f.jpeg", data: Buffer.from(pw) },
    { name: "clean.txt", data: Buffer.from("nothing here") },
  ]));
  assert.equal(scrubZip(file, [pw]).redactions, 3);
  const byName = Object.fromEntries(readZip(readFileSync(file)).map((e) => [e.name, e.data]));
  assert.equal(JSON.parse(byName["trace.trace"].toString()).params.value, "[REDACTED]");
  assert.match(byName["trace.network"].toString(), /password=\[REDACTED\]"/);
  assert.ok(byName["resources/abc.dat"].toString("latin1").endsWith("x[REDACTED]y"));
  assert.equal(byName["screencast/f.jpeg"].toString(), pw, "images are left alone");
  assert.equal(byName["clean.txt"].toString(), "nothing here");
  // unzip(1) agrees the rewritten archive is valid (CRCs, offsets).
  const unzip = spawnSync("unzip", ["-tq", file], { encoding: "utf8" });
  if (!unzip.error) assert.equal(unzip.status, 0, unzip.stdout + unzip.stderr);
  // Nothing to redact: the file is left as it was.
  const before = readFileSync(file);
  assert.equal(scrubZip(file, ["absent-secret"]).redactions, 0);
  assert.ok(readFileSync(file).equals(before));
  writeFileSync(file, "not a zip");
  assert.throws(() => scrubZip(file, [pw]), /not a zip/);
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
      findings: [{ severity: "blocker", category: "product-bug", source: "check", title: "t", flow: "f", step: 1, evidence: ["screens/s.png"], impact: "Nobody can pay", expected: "Pay enabled", actual: "Pay disabled" }] },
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
    "LISTEN 0      128   [fd7a::1]%tailscale0:49407  [::]:*",
    "garbage line",
    "",
  ].join("\n");
  assert.deepEqual(parseSs(out), [
    { host: "127.0.0.53", port: 53, process: null },
    { host: "0.0.0.0", port: 3000, process: "node", pid: 4242 },
    { host: "::1", port: 5432, process: null },
    { host: "*", port: 8080, process: null },
    { host: "fd7a::1", port: 49407, process: null },
  ]);
  // The same port on a VPN address and on localhost: the one localhost reaches is kept.
  assert.deepEqual(parseSs("LISTEN 0 1 100.82.178.47:4000 0.0.0.0:*\nLISTEN 0 1 127.0.0.1:4000 0.0.0.0:*"), [{ host: "127.0.0.1", port: 4000, process: null }]);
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

test("discover --ports finds an app that listens only on ::1", async (t) => {
  const server = http.createServer((q, s) => s.setHeader("Content-Type", "text/html").end("<title>Vite app</title>"));
  const listening = await new Promise((r) => server.once("error", () => r(false)).listen(0, "::1", () => r(true)));
  if (!listening) return t.skip("no IPv6 loopback here");
  t.after(() => server.close());
  const { port } = server.address();
  const found = await discover({ ports: [port] });
  assert.deepEqual(found.apps.map((a) => [a.url, a.title]), [[`http://localhost:${port}`, "Vite app"]]);
  assert.deepEqual([found.skipped, found.notChecked], [[], []]);
});

test("discover: page title", () => {
  assert.equal(extractTitle("<html><head><TITLE data-x=1>\n  Acme &amp; Co &#8211; Sign in\n</TITLE>"), "Acme & Co – Sign in");
  assert.equal(extractTitle("<title></title>"), null);
  assert.equal(extractTitle("no title here"), null);
  assert.equal(extractTitle(undefined), null);
  assert.equal(extractTitle(`<title>${"x".repeat(200)}</title>`).length, 80);
});

test("headed: --headless > --headed > QA_HEADED > browser.headed", () => {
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
});

test("config: browser.headed defaults to false, template sets it", () => {
  const dir = tmp();
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ browser: { viewport: { width: 800, height: 600 } } }));
  assert.equal(loadConfig(dir).browser.headed, false);
  writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify({ browser: { headed: true } }));
  assert.equal(loadConfig(dir).browser.headed, true);
  const tpl = JSON.parse(readFileSync(path.join(here, "..", "templates", "qagaze", "qa.config.json"), "utf8"));
  assert.equal(tpl.browser.headed, false);
});

test("config: a key QAGaze doesn't know is named once, with the one that was probably meant", (t) => {
  const dir = tmp();
  const said = [];
  t.mock.method(console, "error", (line) => said.push(line));
  const load = (cfg) => (writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify(cfg)), loadConfig(dir));
  // The template and every documented key are known; ids and notes aren't settings.
  load(JSON.parse(readFileSync(path.join(here, "..", "templates", "qagaze", "qa.config.json"), "utf8")));
  load({ $schema: "x", "//": "note", disabled: { "a-flow": "why" }, budgets: { lcpMs: { max: 2500 } }, crawl: { timeout: "5m" }, browser: { viewport: { width: 1, height: 1 } } });
  assert.deepEqual(said, []);
  const typos = { baseUrl: "http://127.0.0.1:1", ignoreRequest: [], app: { startTimeoutSecs: 5 }, browser: { viewport: { widht: 3 } }, nonsense: { deep: 1 } };
  load(typos);
  load(typos);
  assert.deepEqual(said.map((l) => /qa\.config\.json: (\S+) isn't a setting of QAGaze(?: \(did you mean (\S+)\?\))?/.exec(l).slice(1)), [
    ["baseUrl", "app.baseUrl"], ["ignoreRequest", "ignoreRequests"], ["app.startTimeoutSecs", "app.startTimeoutSec"], ["browser.viewport.widht", "browser.viewport.width"], ["nonsense", undefined],
  ]);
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

  const cfgPath = path.join(repo, "qagaze", "qa.config.json");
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
  const agents = readFileSync(path.join(here, "..", "templates", "qagaze", "AGENTS.md"), "utf8");
  const skill = readFileSync(path.join(here, "..", "skills", "qagaze", "SKILL.md"), "utf8");
  for (const doc of [agents, skill]) {
    assert.doesNotMatch(doc, /\*\*Checkpoint/);
    assert.doesNotMatch(doc, /waiting at a checkpoint|wait for an OK|localhost ports, OK\?/);
    assert.match(doc, /browser\.headed/);
    assert.match(doc, /one message|\*\*one\*\* message/i);
  }
  assert.match(agents, /One run is the result/); // a QA run reports, it never fixes and reruns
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
  assert.equal(afterBlocker(f, new Map([["model", "skipped"]])), "after model was skipped");
  assert.equal(afterBlocker(f, new Map([["model", "not run: missing-script"]])), "after model was not run: missing-script");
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
  const tpl = loadConfig(path.join(here, "..", "templates", "qagaze"));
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
  const flows = path.join(repo, "qagaze", "flows");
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
  const skill = readFileSync(path.join(here, "..", "skills", "qagaze", "SKILL.md"), "utf8");
  const guide = readFileSync(path.join(here, "..", "docs", "GUIDE.md"), "utf8");
  const tpl = readFileSync(path.join(here, "..", "templates", "qagaze", "flows", "_template.md"), "utf8");
  const agents = readFileSync(path.join(here, "..", "templates", "qagaze", "AGENTS.md"), "utf8");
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
  const f = path.join(tmp(), "live.jsonl");
  const tail = lineTail(f);
  assert.deepEqual(tail.poll(), []); // file not there yet
  writeFileSync(f, 'a\nQA_EV');
  assert.deepEqual(tail.poll(), ["a"]);
  writeFileSync(f, 'a\nQA_EVENT {"type":"note"}\ntail');
  const lines = tail.poll();
  assert.deepEqual(lines.map(qaEventFromLogLine), [{ type: "note" }]);
  assert.deepEqual(tail.flush(), ["tail"]);
  // The harness prints plain `QA_EVENT {json}` lines on stdout; anything else is noise.
  assert.deepEqual(qaEventFromLogLine('QA_EVENT {"type":"step","index":1}\r'), { type: "step", index: 1 });
  assert.equal(qaEventFromLogLine('{"msg":"QA_EVENT {}"}'), null, "only plain stdout lines carry events");
  assert.equal(qaEventFromLogLine("QA_EVENT not json"), null);
  assert.equal(qaEventFromLogLine("QA_EVENT [1]"), null);
  assert.equal(qaEventFromLogLine("hello"), null);
  assert.equal(stepLine({ index: 3, name: "open settings", status: "passed", ms: 2100 }, { color: false }), "  ✓ 03 open settings 2.1s");
  assert.equal(stepLine({ index: 5, name: "save", status: "failed", ms: 1000, error: "no button\nstack" }, { color: false }), "  ✗ 05 save 1.0s  no button");
});

test("live.md says when it was updated in local time, like the run ids", () => {
  const dir = tmp();
  new LiveLog(dir, { runId: "20261224-151756-abc", secrets: [], total: 1 }).writeMd();
  const at = /updated (\d\d):\d\d:\d\d$/m.exec(readFileSync(path.join(dir, "live.md"), "utf8"));
  assert.ok(at && [0, 1].includes((new Date().getHours() - Number(at[1]) + 24) % 24), at?.[0]);
});

test("docs: watch a script while it runs (fail-fast, watch, stop)", () => {
  const root = path.join(here, "..");
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "README.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8");
    for (const s of ["--fail-fast", "qagaze watch latest", "--follow", "qagaze stop latest"]) assert.ok(doc.includes(s), `${rel}: ${s}`);
  }
  const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" }).stdout;
  assert.match(help, /watch \[run\]/);
  assert.match(help, /stop \[run\]/);
});

test("spec steps: numbered items under ## Steps only", () => {
  const spec = `---
id: deck
---
<!-- 1. not a step: a comment -->
Intro text.
1. not a step: before ## Steps

## Steps
1. Open /settings and pick **English** (exact)
2) Type the prompt
   1. an indented sub-item is part of step 2
   - so is a bullet
\`\`\`
3. inside a code fence
\`\`\`
3. Generate the deck

## What good looks like
1. not a step either
`;
  assert.deepEqual(specSteps(spec), [
    { n: 1, text: "Open /settings and pick **English** (exact)" },
    { n: 2, text: "Type the prompt" },
    { n: 3, text: "Generate the deck" },
  ]);
  assert.deepEqual(specSteps("## Steps\n- open\n- click"), []);
});

test("spec steps: sub-headings group the steps; the whole list may be indented", () => {
  const nums = (text) => specSteps(text).map((s) => s.n);
  assert.deepEqual(nums("## Steps\n\n### Cart\n1. Add\n2. Open the cart\n\n### Steps for guests\n3. Pay\n\n## Watch for\n1. Slow loading\n"), [1, 2, 3]);
  assert.deepEqual(nums("## Steps\n  1. Add\n     1. nested\n  2. Open\n"), [1, 2]);
  assert.deepEqual(nums("## Steps\n1. Add\n   1. nested\n2. Open\n"), [1, 2]);
});

test("script steps: step( inside a string, template or regex isn't a call", () => {
  const src = [
    'await step("1. Open", async () => {',
    "  await expect(page.getByText(/step (\\d) of [/3\"]/i)).toBeVisible();",
    '  note("3 step(s) left"); note(`step (${n})`);',
    "  const half = total / 2 / step.length;",
    '}, { expect: "The wizard is on its first step (of 3)" });',
    "await step ('2. Next', fn);",
    "await step(title, fn);",
  ].join("\n");
  assert.deepEqual(scriptSteps(src), [{ title: "1. Open", line: 1 }, { title: "2. Next", line: 6 }, { title: null, line: 7 }]);
  // A template inside the ${…} of another: its quotes, its // and its braces don't end the outer one early.
  const nested = [
    'await step("1. Open", fn);',
    "note(`row ${rows.map((r) => { return `${r ? `it's step (1)` : '}'}`; })} of http://x/${n ? `//cdn` : '`'}\n step (2)`);",
    'await step("2. Next", async () => { note(`${await (async () => { await step("3. Inside", fn); })()}`); });',
  ].join("\n");
  assert.deepEqual(scriptSteps(nested), [{ title: "1. Open", line: 1 }, { title: "2. Next", line: 4 }, { title: "3. Inside", line: 4 }]);
});

test("script steps: literal titles, comments ignored, dynamic titles flagged", () => {
  const src = `// qagaze flow: x spec:none
// Not automatable: "the layout feels calm" (step("9. not code"))
/* step("8. also a comment") */
import { step } from "../lib/qa.mjs";
await step("1. Open \\"home\\"", async () => { await page.goto("http://x//y"); });
await step('2. Pick it', fn);
await step(\`setup: seed\`, fn);
await step(\`\${n}. dynamic\`, fn);
await step(name, fn);
page.step("not ours");
`;
  assert.deepEqual(scriptSteps(src), [
    { title: '1. Open "home"', line: 5 },
    { title: "2. Pick it", line: 6 },
    { title: "setup: seed", line: 7 },
    { title: null, line: 8 },
    { title: null, line: 9 },
  ]);
});

test("trace: missing, extra, out-of-order and duplicate steps; setup steps allowed", () => {
  const spec = [{ n: 1, text: "Open" }, { n: 2, text: "Pick English" }, { n: 3, text: "Generate" }];
  const sc = (...titles) => titles.map((title, i) => ({ title, line: i + 1 }));
  assert.deepEqual(checkTrace(spec, sc("setup: sign in", "0. seed", "1. Open", "2. Pick English", "3. Generate", "setup: switch the language back")), []);
  const missing = checkTrace(spec, sc("1. Open", "3. Generate"));
  assert.deepEqual(missing, ['spec step 2 "Pick English" has no script step: add step("2. …")']);
  const extra = checkTrace(spec, sc("1. Open", "2. Pick", "3. Generate", "4. Export", "check toast"));
  assert.equal(extra.length, 2);
  assert.match(extra[0], /line 4: step "4\. Export": the spec has no step 4/);
  assert.match(extra[1], /line 5: step "check toast" has no spec step number.*"setup:" \/ "0\."/);
  assert.deepEqual(checkTrace(spec, sc("1. Open", "3. Generate", "2. Pick")), ["steps out of order: the script does 1, 3, 2; the spec's order is 1, 2, 3"]);
  assert.deepEqual(checkTrace(spec, sc("1. Open", "2. Pick", "2. Pick again", "3. Generate")), ["spec step 2 is scripted 2 times (lines 2, 3): one step() per spec step; put its sub-checks inside it"]);
  assert.match(checkTrace(spec, [{ title: null, line: 7 }, ...sc("1. a", "2. b", "3. c")])[0], /line 7: step title isn't a plain string/);
  assert.match(checkTrace([], sc("1. Open"), { specFile: "flows/x.md" })[0], /flows\/x\.md has no numbered steps under `## Steps`/);
  assert.match(checkTrace([{ n: 1, text: "a" }, { n: 1, text: "b" }], sc("1. a"))[0], /number its steps 1, 2, 3… \(found 1, 1\)/);
});

test("cli: stamp refuses scripts that don't follow the spec; flows shows drift", () => {
  const repo = tmp();
  const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  assert.equal(cli(["init", "--dir", repo]).status, 0);
  const qa = path.join(repo, "qagaze");
  writeFileSync(path.join(qa, "flows", "deck.md"), "---\nid: deck\n---\n## Steps\n1. Open the editor\n2. Pick English\n3. Generate\n");
  const script = path.join(qa, "scripts", "deck.flow.mjs");
  const body = (...titles) => `import { flow, step } from "../lib/qa.mjs";\nexport default flow("deck", async () => {\n${titles.map((t) => `  await step(${JSON.stringify(t)}, async () => {});`).join("\n")}\n});\n`;
  writeFileSync(script, body("1. Open the editor", "3. Generate", "3. Generate again", "check it"));
  const bad = cli(["stamp", "deck"]);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stderr, /deck: not stamped: scripts\/deck\.flow\.mjs doesn't follow flows\/deck\.md step by step/);
  assert.match(bad.stderr, /spec step 2 "Pick English" has no script step/);
  assert.match(bad.stderr, /spec step 3 is scripted 2 times/);
  assert.match(bad.stderr, /step "check it" has no spec step number/);
  assert.ok(!readFileSync(script, "utf8").includes("qagaze flow:"), "refused stamp wrote a header");
  assert.match(cli(["flows"]).stdout, /deck\s+unstamped/);

  writeFileSync(script, body("setup: sign in", "1. Open the editor", "2. Pick English", "3. Generate"));
  assert.equal(cli(["stamp", "deck"]).status, 0);
  assert.match(cli(["flows"]).stdout, /deck\s+ok/);
  // Edited after the stamp: the spec didn't change, but the script no longer follows it.
  const stamped = readFileSync(script, "utf8");
  writeFileSync(script, stamped.replace('"2. Pick English"', '"pick English"'));
  const listed = cli(["flows"]).stdout;
  assert.match(listed, /deck\s+drift/);
  assert.match(listed, /- line \d+: step "pick English" has no spec step number/);
  assert.match(listed, /1 flow\(s\) need a script written or refreshed/);
  const json = JSON.parse(cli(["flows", "--json"]).stdout)[0];
  assert.equal(json.state, "drift");
  assert.ok(json.drift.some((p) => p.includes('spec step 2 "Pick English" has no script step')));
  assert.equal(cli(["stamp", "--all"]).status, 1);
});

test("judgments: intent review (matches_spec) gates a pass", () => {
  const dir = tmp();
  const results = { gate: { status: "passed" }, flows: [
    { id: "deck", status: "passed", steps: [{ index: 1, name: "1. Open", status: "passed" }, { index: 2, name: "2. Pick English", status: "passed" }] },
    { id: "other", status: "skipped", steps: [] },
  ] };
  const step = (n, matches_spec, spec_reason = "as the spec says") => ({ flow: "deck", step: n, verdict: "ok", matches_spec, spec_reason });
  const j = (verdict, steps) => validateJudgments({ verdict, summary: "s", steps, findings: [] }, results, dir);
  assert.deepEqual(j("pass", [step(1, "yes"), step(2, "yes")]), { errors: [], warnings: [] });

  const no = j("pass", [step(1, "yes"), step(2, "no", 'picked "Auto (English)", not English')]);
  assert.ok(no.errors.some((e) => e.includes('deck #2 doesn\'t match the flow spec (matches_spec: "no")')), no.errors.join("\n"));
  assert.ok(j("pass-with-issues", [step(1, "yes"), step(2, "no")]).errors.length);
  assert.deepEqual(j("inconclusive", [step(1, "yes"), step(2, "no")]).errors, []);

  const missing = j("pass", [step(1, "yes"), { flow: "deck", step: 2, verdict: "ok" }]);
  assert.ok(missing.errors.some((e) => e.includes("passed flow deck: step #2 has no matches_spec")), missing.errors.join("\n"));
  const missingFail = j("fail", [{ flow: "deck", step: 1, verdict: "ok" }]);
  assert.deepEqual(missingFail.errors, []);
  assert.ok(missingFail.warnings.some((w) => w.includes("steps #1, #2 have no matches_spec")));

  const shape = j("fail", [step(1, "maybe"), step(2, "yes", "")]);
  assert.ok(shape.errors.some((e) => e.includes('steps[0]: matches_spec must be "yes" or "no"')));
  assert.ok(shape.errors.some((e) => e.includes("steps[1]: matches_spec needs a one-line spec_reason")));
});

test("docs: scripts follow the flow spec (traceability, intent before code, intent review)", () => {
  const root = path.join(here, "..");
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "templates/qagaze/AGENTS.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8");
    for (const s of ["setup:", "drift", "matches_spec"]) assert.ok(doc.includes(s), `${rel}: ${s}`);
  }
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "templates/qagaze/AGENTS.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8");
    for (const s of ["Auto (English)", "Intent before code", "header comment"]) assert.ok(doc.toLowerCase().includes(s.toLowerCase()), `${rel}: ${s}`);
  }
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.match(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")} \\(\\d{4}-\\d\\d-\\d\\d\\)$`, "m"), "the changelog has this version, with its date");
  // The flow template's own steps are traceable.
  const tpl = readFileSync(path.join(root, "templates", "qagaze", "flows", "_template.md"), "utf8");
  assert.deepEqual(specSteps(tpl).map((s) => s.n), [1, 2, 3, 4]);
});

test("docs: build scripts first, then run QA on frozen scripts", () => {
  const root = path.join(here, "..");
  // The README is for people who don't know the tool yet: it has what they can say, not the states of a script.
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "README.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8").replace(/\s+/g, " ").toLowerCase();
    for (const s of ["--strict", "build scripts", "run qa", "frozen", ...(rel === "README.md" ? [] : ["not built", "needs rebuild", "scripts changed during the run"])]) assert.ok(doc.includes(s), `${rel}: ${s}`);
    assert.ok(!doc.includes("--allow-unbuilt"), `${rel}: --allow-unbuilt is gone`);
  }
  const help = spawnSync(process.execPath, [CLI, "run", "--help"], { encoding: "utf8" }).stdout;
  assert.match(help, /--strict/);
  assert.doesNotMatch(help, /--allow-unbuilt/);
  assert.match(help, /--only <one id>/);
});

test("docs: Playwright engine, nothing left of the old name or engine", () => {
  const root = path.join(here, "..");
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "README.md", "templates/qagaze/README.md", "templates/qagaze/flows/_template.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8");
    for (const gone of ["flowOptions", "--vus", "--duration 2m", "k6 browser", "__ENV", "grafana.com"]) assert.ok(!doc.includes(gone), `${rel}: ${gone}`);
    assert.ok(doc.includes(".flow.mjs"), `${rel}: .flow.mjs`);
  }
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "README.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8");
    assert.ok(doc.includes("show-trace"), `${rel}: show-trace`);
  }
  // show-trace opens a window: an agent needs a way to read the trace as text.
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "templates/qagaze/AGENTS.md"]) assert.match(readFileSync(path.join(root, rel), "utf8"), /unzip -p <run>\/traces\/<flow>\.zip trace\.trace \| grep/, rel);
  const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /^## 0\.7\.0 \(2026-12-25\)$/m);
  assert.doesNotMatch(changelog, /unreleased/i);
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  for (const v of [JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version, lock.version, lock.packages[""].version]) assert.equal(v, "0.7.0");
  for (const rel of ["skills/qagaze/SKILL.md", "docs/GUIDE.md", "README.md"]) {
    const doc = readFileSync(path.join(root, rel), "utf8");
    for (const want of ["qagaze crawl", "qagaze recall", "qagaze decide", "knowledge --check", "accessibility"]) assert.ok(doc.includes(want), `${rel}: ${want}`);
  }
});

test("bug fingerprints: ids, queries, numbers, timestamps and quotes don't change them", () => {
  assert.equal(normalizeText(`Order "A1" failed at 2026-12-20T10:00:03.123Z (id 8f3a9c21-0b6e-4c55-9d2a-1f2e3d4c5b6a)`), "order a failed at (id )");
  assert.equal(normalizeText("GET /api/decks/65f1c0ffee12ab34cd56ef78?page=2&t=1734 → 500"), normalizeText("GET /api/decks/65f1c0ffee12ab34cd56ef99?page=9 → 502"));
  assert.equal(normalizeText("Toast 'Saved' at 10:42:07 PM"), normalizeText('Toast "Saved" at 9:01 am'));
  assert.equal(normalizeText("Deck clx9k2m3n0000abcd not found"), normalizeText("Deck clz1q8w7e0000wxyz not found"));
  assert.notEqual(normalizeText("Settings 404"), normalizeText("Profile 404"));

  const results = { flows: [{ id: "settings", steps: [
    { index: 2, name: "2. Open settings", specStep: 2, error: "expected element to be visible after 10000ms: locator 'text=Settings' (req 8f3a9c21-0b6e-4c55-9d2a-1f2e3d4c5b6a)\n  at step" },
    { index: 3, name: "3. Save", specStep: 3, error: "expected element to be visible after 10000ms: locator 'text=Settings'" },
  ] }] };
  const check = (o) => ({ severity: "major", category: "product-bug", source: "check", flow: "settings", step: 2, title: "Settings 404", ...o });
  // A failed check: the spec step and the assertion's first line, not the title.
  assert.equal(fingerprintText(check(), results), "step 2: expected element to be visible after ms: locator text=settings (req )");
  assert.equal(fingerprint(check(), results), fingerprint(check({ title: "Settings page is a 404" }), results));
  const other = { flows: [{ id: "settings", steps: [{ ...results.flows[0].steps[0], error: "expected element to be visible after 15000ms: locator 'text=Settings' (req 0d1c2b3a-4f5e-4a6b-8c7d-9e8f7a6b5c4d)" }, results.flows[0].steps[1]] }] };
  assert.equal(fingerprint(check(), results), fingerprint(check(), other), "different id and timeout: same bug");
  assert.notEqual(fingerprint(check(), results), fingerprint(check({ step: 3 }), results), "another spec step: another bug");
  assert.notEqual(fingerprint(check(), results), fingerprint(check({ category: "visual" }), results));
  assert.notEqual(fingerprint(check(), results), fingerprint(check({ flow: "login", step: undefined }), results));
  assert.match(fingerprint(check(), results), /^[0-9a-f]{12}$/);
  // Agent findings: the title, normalized.
  const agent = (title) => ({ severity: "minor", category: "visual", source: "agent", flow: "login", title });
  assert.equal(fingerprint(agent("Avatar broken on /profile?id=42"), results), fingerprint(agent("avatar broken on /profile?id=77&tab=1"), results));
  assert.equal(fingerprint(agent(`Deck "Q3 plan" shows id 65f1c0ffee12ab34cd56ef78`), results), fingerprint(agent(`Deck 'Q4 plan' shows id 0011aabbccddeeff00112233`), results));
});

test("bug files: front matter round trip; the body is kept and only Evidence is refreshed", () => {
  const meta = { id: "0a1b2c3d4e5f", title: 'Pay "button" stays disabled: true', status: "open", severity: "major", category: "product-bug", flows: ["checkout", "cart"], firstSeen: { run: "20261220-100001-abc", date: "2026-12-20T10:00:01.000Z", sha: null }, lastSeen: { run: "r2", date: "2026-12-21T10:00:01.000Z", sha: "abc" }, seenCount: 2, fixedIn: null };
  const text = formatBug(meta, "# x\n");
  assert.match(text, /^---\nid: "0a1b2c3d4e5f"\ntitle: "Pay \\"button\\" stays disabled: true"\nstatus: open\n/);
  assert.match(text, /\nflows: \[checkout, cart\]\n/);
  assert.match(text, /\nfirstSeen: \{ run: "20261220-100001-abc", date: "2026-12-20T10:00:01.000Z", sha: null \}\n/);
  assert.deepEqual(parseBug(text), { meta, body: "# x\n" });
  // Hand edits in plain YAML still parse.
  assert.deepEqual(parseBug("---\nstatus: wontfix\nflows: [a, 'b']\ntitle: It's broken\n---\nbody").meta, { status: "wontfix", flows: ["a", "b"], title: "It's broken" });

  const body = "# Bug\n\n## Repro\nClick Pay.\n\n## Evidence\n- `old.jpg`\n\n## Notes\nkeep me\n";
  const next = refreshEvidence(body, ["reports/runs/r2/a.jpg"]);
  assert.match(next, /## Repro\nClick Pay\.\n/);
  assert.match(next, /## Evidence\n<!--[^\n]*-->\n- `reports\/runs\/r2\/a\.jpg`\n\n## Notes\nkeep me\n$/);
  assert.doesNotMatch(next, /old\.jpg/);
  assert.equal(refreshEvidence(next, ["reports/runs/r2/a.jpg"]), next);
  assert.match(refreshEvidence("# Bug\n\nmy notes", ["a.jpg"]), /my notes\n\n## Evidence\n<!--[^\n]*-->\n- `a\.jpg`\n$/);
  assert.match(refreshEvidence("# Bug\n## Evidence\n- `x`\n", ["y"]), /## Evidence\n<!--[^\n]*-->\n- `y`\n$/);
});

test("judgments: in-depth findings, checklist and confidence", () => {
  const dir = tmp();
  const results = { gate: { status: "passed" }, flows: [] };
  const shallow = validateJudgments({ verdict: "fail", summary: "x", steps: [], findings: [{ id: "F1", severity: "major", category: "ux", source: "agent", title: "t" }] }, results, dir);
  assert.deepEqual(shallow.errors, []);
  assert.ok(shallow.warnings.some((w) => w.includes("add impact, expected, actual")));
  const bad = validateJudgments({ verdict: "pass-with-issues", summary: "x", steps: [],
    findings: [{ id: "F1", severity: "minor", category: "ux", source: "agent", title: "t", confidence: "sure", repro: "click" }],
    checklist: [{ area: "Sign in", check: "wrong password", result: "maybe" }, { area: "A", check: "b", result: "issue", finding: "F9" }] }, results, dir);
  for (const e of ["confidence must be", "repro must be", "result must be", "\"F9\" isn't a finding id"]) assert.ok(bad.errors.some((x) => x.includes(e)), e);
  const ok = validateJudgments({ verdict: "pass-with-issues", summary: "x", steps: [],
    findings: [{ id: "F1", severity: "minor", category: "ux", source: "agent", title: "t", confidence: "low", repro: ["open /", "click"] }],
    checklist: [{ area: "Sign in", check: "wrong password", result: "pass" }, { area: "Sign in", check: "2FA", result: "not-tested" }, { area: "A", check: "b", result: "issue", finding: "F1" }] }, results, dir);
  assert.deepEqual(ok.errors, []);
  assert.ok(ok.warnings.some((w) => w.includes("not-tested needs a note")));
});

test("modes: which flows a mode runs, --url and local hosts", async () => {
  const { modeBlocker, modeWarning, isLocalUrl, modeProblem } = await import("../src/modes.mjs");
  const { withUrl } = await import("../src/util.mjs");
  assert.equal(modeBlocker("read-only", { data: "read" }), null);
  assert.match(modeBlocker("read-only", { data: null }), /needs mode standard/);
  assert.equal(modeBlocker("standard", { data: "write" }), null);
  assert.match(modeBlocker("standard", { data: "setup" }), /needs mode full/);
  assert.equal(modeBlocker("full", { data: "setup" }), null);
  assert.ok(modeProblem("yolo"));
  assert.ok(isLocalUrl("http://localhost:3000") && isLocalUrl("http://127.0.0.1:8000") && isLocalUrl("http://app.test"));
  assert.ok(!isLocalUrl("https://staging.example.com"));
  assert.match(modeWarning("full", "https://staging.example.com"), /isn't local/);
  assert.equal(modeWarning("standard", "https://staging.example.com"), null);
  // Standard mode warns when a flow that will run writes to an app others may use.
  const flows = [{ id: "look", data: "read" }, { id: "edit", data: null }];
  assert.match(modeWarning("standard", "https://staging.example.com", flows), /isn't local: edit will create, change and delete data there \(--mode read-only only looks\)/);
  assert.equal(modeWarning("standard", "https://staging.example.com", [flows[0]]), null);
  assert.equal(modeWarning("standard", "http://localhost:3000", flows), null);
  const cfg = withUrl({ app: { baseUrl: "http://localhost:3000", start: "npm run dev", stop: "x", restart: "y", logs: "z" } }, "https://preview.example.com/app/");
  assert.equal(cfg.app.baseUrl, "https://preview.example.com/app");
  assert.deepEqual([cfg.app.start, cfg.app.stop, cfg.app.restart, cfg.app.logs], ["", "", "", ""]);
  assert.throws(() => withUrl(cfg, "ftp://x"), /http/);
  assert.throws(() => withUrl(cfg, "https://u:p@x.com"), /credentials/);
});

test("docs: every command is in the README; the playbook and skill cover plan, triage, dashboard and inbox", () => {
  const read = (p) => readFileSync(path.join(here, "..", p), "utf8");
  const help = spawnSync(process.execPath, [path.join(here, "..", "bin", "qagaze.mjs"), "--help"], { encoding: "utf8" }).stdout;
  const commands = [...help.matchAll(/^ {2}([a-z][a-z-]+)(?= )/gm)].map((m) => m[1]);
  assert.ok(commands.length >= 20, commands.join());
  const readme = read("README.md");
  for (const cmd of commands) assert.ok(readme.includes(`| \`qagaze ${cmd}`), `README's CLI table has ${cmd}`);
  for (const [file, words] of [
    ["templates/qagaze/AGENTS.md", ["qagaze plan", "qagaze triage", "qagaze dashboard", "qagaze inbox", "decisions --remove", "flows --disable", "PRACTICES.md", "`unsettled`"]],
    ["skills/qagaze/SKILL.md", ["qagaze plan", "qagaze triage", "qagaze dashboard", "qagaze inbox", "false-positive"]],
    ["docs/GUIDE.md", ["qagaze plan", "qagaze triage", "qagaze dashboard", "decisions --remove", "flows --disable", "settleMs", "false-positive", "| `mode` |", "| `disabled` |"]],
  ])
    for (const w of words) assert.ok(read(file).includes(w), `${file} mentions ${w}`);
  assert.ok(read("skills/qagaze/SKILL.md").match(/^description: "(.*)"$/m)[1].length <= 1024, "skill descriptions are at most 1024 characters");
});

test("one-line errors: what was looked at, expected and received, each with a fair share of the line", () => {
  const err = (locator, received) => `the user's email\nexpect(locator).toContainText(expected) failed\nLocator: ${locator}\nExpected substring: "qa@example.test"\nReceived string:    "${received}"\nTimeout: 10000ms`;
  assert.equal(shortError(err("locator('#who')", "other@example.com")), `the user's email · Locator: locator('#who') · Expected substring: "qa@example.test" · Received string: "other@example.com"`);
  const long = shortError(err(`locator('${"div > ".repeat(60)}')`, "x".repeat(900)));
  assert.ok(long.length <= 240, String(long.length));
  assert.match(long, /Locator: locator\('div > [^·]*… · Expected substring: "qa@example\.test" · Received string: "x+…$/);
  assert.equal(shortError("locator.click: Timeout 200ms exceeded.\nwaiting for getByRole('button')\n<span>cover</span> intercepts pointer events"), "locator.click: Timeout 200ms exceeded. · waiting for getByRole('button') · <span>cover</span> intercepts pointer events");
  assert.equal(shortError("the price\nLocator: locator('.p')\nError: strict mode violation: locator('.p') resolved to 2 elements:\n1) <p>"), "the price · Locator: locator('.p') · Error: strict mode violation: locator('.p') resolved to 2 elements:");
  assert.equal(shortError(undefined), "");
  // A list comes as a diff: both sides are named, also when one of them is only missing something.
  const list = (...diff) => `the prices\nexpect(received).toEqual(expected) // deep equality\n- Expected  - 1\n+ Received  + 1\n${diff.join("\n")}\nTimeout: 5000ms`;
  assert.equal(shortError(list("  Array [", '    "a",', '-   "c",', '+   "b",', "  ]")), 'the prices · Expected: "c", · Received: "b",');
  assert.equal(shortError(list("@@ -1,3 +1,2 @@", '    "a",', '-   "b",', "  ]")), 'the prices · Expected: "b",');
  assert.equal(stepLine({ index: 3, name: "check who", status: "failed", ms: 500, error: err("locator('#who')", "b") }, { color: false }), `  ✗ 03 check who 0.5s  the user's email · Locator: locator('#who') · Expected substring: "qa@example.test" · Received string: "b"`);
});

test("a file is replaced in one go: a failed write leaves the old one whole and nothing beside it", () => {
  const dir = tmp();
  const file = path.join(dir, "ledger.json");
  writeFileSync(file, "old", { mode: 0o640 });
  symlinkSync(file, path.join(dir, "link.json"));
  writeFileSafe(path.join(dir, "link.json"), "new");
  assert.ok(lstatSync(path.join(dir, "link.json")).isSymbolicLink());
  assert.deepEqual([readFileSync(file, "utf8"), statSync(file).mode & 0o777], ["new", 0o640]);
  writeFileSafe(path.join(dir, "fresh.json"), "1");
  // A write that ends half-way, as on a full disk: here the system allows no file of more than 1 KB.
  const util = new URL("../src/util.mjs", import.meta.url).href;
  const r = spawnSync("sh", ["-c", 'ulimit -f 1; exec "$0" --input-type=module -e "$1"', process.execPath, `import { writeFileSafe } from ${JSON.stringify(util)}; writeFileSafe(${JSON.stringify(file)}, "x".repeat(9000));`], { encoding: "utf8" });
  assert.match(r.stderr, /EFBIG/);
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.deepEqual(readdirSync(dir).sort(), ["fresh.json", "ledger.json", "link.json"]);
});

test("what a command prints: paths a shell can read back, file errors as one line", () => {
  for (const s of ["/a/My Projects/run", "it's", "a#b&c", "$HOME", "plain/path-1.2"]) assert.equal(spawnSync("sh", ["-c", `printf %s ${shq(s)}`], { encoding: "utf8" }).stdout, s);
  assert.equal(shq("plain/path-1.2"), "plain/path-1.2");
  const dir = path.join(tmp(), "My Projects", "run 1");
  mkdirSync(dir, { recursive: true });
  new LiveLog(dir, { runId: "x", secrets: [], total: 1 }).writeMd();
  assert.ok(readFileSync(path.join(dir, "live.md"), "utf8").includes(`\`qagaze stop '${dir}'\``));
  const e = (code, syscall) => Object.assign(new Error(`${code}: no`), { code, syscall });
  assert.match(errorText(e("ENOSPC", "write")), /qagaze: ENOSPC: no \(free some space/);
  assert.match(errorText(e("EACCES", "spawn x")), /\n +at /); // a program that can't be started isn't about who owns qagaze/
  assert.match(errorText(new TypeError("a bug")), /TypeError: a bug\n +at /);
});

test("git: more than 1 MB of output is no failure", () => {
  const repo = tmp();
  assert.deepEqual(gitState(repo), { branch: null, sha: null, dirty: null });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  assert.equal(gitState(repo).dirty, false);
  for (let i = 0; i < 5200; i++) writeFileSync(path.join(repo, `${String(i).padStart(5, "0")}${"x".repeat(210)}`), "");
  assert.equal(gitState(repo).dirty, true);
  assert.equal(git(["ls-files", "--others"], repo).split("\n").length, 5200);
});

test("console messages: a failed resource is named, without its query", () => {
  assert.equal(consoleText({ text: "Failed to load resource: net::ERR_FAILED", url: "http://x/a.png?t=1" }), "Failed to load resource: net::ERR_FAILED (http://x/a.png)");
  assert.equal(consoleText({ text: "Failed to load resource: net::ERR_FAILED" }), "Failed to load resource: net::ERR_FAILED");
  assert.equal(consoleText({ text: "boom", url: "http://x/app.js" }), "boom");
});
