// `qagaze plan`, QA modes and switched-off flows: what a run would do, and that the run does the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { playwrightChromium } from "../src/run.mjs";
import { findBrowser } from "../src/util.mjs";
import { CLI, makeRepo } from "./helpers.mjs";

const ready = (await playwrightChromium()) || findBrowser({});

function withFlows() {
  const r = makeRepo("qagaze-plan-");
  r.flow("look", "data: read");
  r.flow("edit"); // no data: counts as write
  r.flow("signup", "data: setup");
  r.flow("billing", "requires: [STRIPE_TEST_KEY]");
  r.flow("later", "", { built: false });
  const plan = (...args) => {
    const p = r.qa("plan", "--json", ...args);
    assert.equal(p.code, 0, p.out);
    const j = JSON.parse(p.stdout);
    return { ...j, ids: j.run.map((f) => f.id).sort(), why: Object.fromEntries(j.skip.map((f) => [f.id, f.why])) };
  };
  return { ...r, plan };
}

test("plan: the mode decides which flows run; missing names, unbuilt and switched-off flows are listed with why", () => {
  const { qa, cfg, plan } = withFlows();
  let p = plan();
  assert.equal(p.mode, "standard");
  assert.deepEqual(p.ids, ["edit", "look"]);
  assert.match(p.why.signup, /full/);
  assert.match(p.why.later, /not built/);
  assert.match(p.why.billing, /STRIPE_TEST_KEY/);
  assert.ok(p.needs.some((n) => n.includes("STRIPE_TEST_KEY")));
  assert.deepEqual(plan("--mode", "read-only").ids, ["look"]);
  assert.deepEqual(plan("--mode", "full").ids, ["edit", "look", "signup"]);
  assert.ok(plan("--build").ids.includes("later"), "--build counts unbuilt flows");
  assert.equal(qa("plan", "--mode", "yolo").code, 2);

  assert.equal(qa("flows", "--disable", "edit", "--reason", "being redesigned").code, 0);
  assert.deepEqual(cfg().disabled, { edit: "being redesigned" });
  p = plan();
  assert.deepEqual(p.ids, ["look"]);
  assert.match(p.why.edit, /being redesigned/);
  assert.match(qa("flows").out, /edit .*\[disabled: being redesigned\]/);
  // Building one flow ignores the switch and its state, in the plan as in the run.
  assert.deepEqual(plan("--only", "edit").ids, ["edit"]);
  assert.match(plan("--only", "later").why.later, /not built/, "nothing to run without a script");

  assert.equal(qa("flows", "--disable", "nope").code, 2);
  assert.equal(qa("flows", "--reason", "x").code, 2);
  assert.equal(qa("flows", "--enable", "edit").code, 0);
  assert.equal(cfg().disabled, undefined);
  cfg((c) => ({ ...c, disabled: ["edit"] }));
  assert.equal(qa("flows", "--enable", "edit").code, 2, "a broken config is a usage error, not overwritten");
  assert.deepEqual(cfg().disabled, ["edit"]);
});

test("run: does what the plan says; --url restarts nothing; a run that tested nothing says so", { skip: !ready && "no Chromium installed", timeout: 120_000 }, async () => {
  const { repo, qaDir, qa, flow } = withFlows();
  flow("reboot", "data: read\nrestart: before");
  const app = http.createServer((q, s) => s.setHeader("Content-Type", "text/html").end("<title>ok</title><h1>ok</h1>")).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  const url = `http://127.0.0.1:${app.address().port}`;
  const run = (...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "run", "--url", url, ...args], { cwd: repo, env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
    child.on("close", (code) => {
      const dir = path.join(qaDir, "reports", readlinkSync(path.join(qaDir, "reports", "latest")));
      resolve({ code, out, dir, r: JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8")) });
    });
  });
  try {
    assert.equal(qa("flows", "--disable", "billing").code, 0);
    const a = await run("--mode", "read-only");
    assert.equal(a.code, 0, a.out);
    const status = Object.fromEntries(a.r.flows.map((f) => [f.id, f.status]));
    assert.deepEqual(status, { look: "passed", edit: "skipped", signup: "skipped", billing: "skipped", later: "skipped", reboot: "skipped" });
    const why = Object.fromEntries(a.r.flows.map((f) => [f.id, f.error]));
    assert.match(why.edit, /read-only|mode/);
    assert.match(why.billing, /switched off|disabled/);
    assert.match(why.reboot, /--url/);
    const summary = readFileSync(path.join(a.dir, "summary.md"), "utf8");
    assert.match(summary, /Mode:.*read-only/);
    assert.match(summary, /Switched off .*: billing/);

    assert.equal(qa("flows", "--disable", "look").code, 0);
    const b = await run("--mode", "read-only");
    assert.equal(b.code, 0, b.out);
    assert.match(b.out, /Nothing was tested/);
    assert.match(readFileSync(path.join(b.dir, "summary.md"), "utf8"), /Nothing was tested/);
    assert.match(readFileSync(path.join(b.dir, "report.html"), "utf8"), /Nothing was tested/);
  } finally {
    app.close();
  }
});
