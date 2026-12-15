import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listFlows, parseFrontMatter, stampScript } from "../src/flows.mjs";
import { scrubDir } from "../src/scrub.mjs";
import { validateJudgments } from "../src/report.mjs";
import { durationMs } from "../src/run.mjs";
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
