import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listFlows, parseFrontMatter, stampScript } from "../src/flows.mjs";
import { scrubDir } from "../src/scrub.mjs";
import { validateJudgments } from "../src/report.mjs";
import { durationMs } from "../src/run.mjs";
import { extractTitle, isLocal, parseLsof, parseSs } from "../src/discover.mjs";
import { parseEnvFile, secretValues } from "../src/util.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "qa-assist-test-"));

test("front matter", () => {
  const { meta, body } = parseFrontMatter("---\nid: a\ntags: [x, y]\ntitle: 'Hi'\n---\n## Steps\n");
  assert.deepEqual(meta, { id: "a", tags: ["x", "y"], title: "Hi" });
  assert.equal(body, "## Steps\n");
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
