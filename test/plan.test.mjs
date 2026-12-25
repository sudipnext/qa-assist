// `qagaze plan`, QA modes and switched-off flows: what a run would do, and that the run does the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, readlinkSync, writeFileSync } from "node:fs";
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
  assert.deepEqual(p.run.map((f) => f.syntaxError), [null, null]);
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

test("plan: a script Node can't parse is named: its flow will fail", () => {
  const { qa, qaDir, plan } = withFlows();
  const script = path.join(qaDir, "scripts", "edit.flow.mjs");
  writeFileSync(script, `${readFileSync(script, "utf8")}const x = ;\n`);
  assert.equal(plan("--only", "edit").run[0].syntaxError, "scripts/edit.flow.mjs:6: Unexpected token ';'");
  assert.match(qa("plan", "--only", "edit").out, /it will fail, its script is broken: scripts\/edit\.flow\.mjs:6: Unexpected token ';'/);
});

test("plan: a script without a spec is listed; --only runs it, --build can't write it", () => {
  const { qaDir, plan } = withFlows();
  writeFileSync(path.join(qaDir, "scripts", "orphan.flow.mjs"), "export default 1;\n");
  assert.equal(plan().why.orphan, "not built: no flows/orphan.md");
  assert.ok(!plan().unlabelled.includes("orphan"), "there's no flow file to add data: to");
  assert.equal(plan("--build").why.orphan, "not built: no flows/orphan.md");
  assert.deepEqual(plan("--only", "orphan").ids, ["orphan"]);
});

test("plan: what a mode unblocks next, a warning for writes on a shared URL, whole labels in the gaps", () => {
  const { qaDir, flow, cfg, plan } = withFlows();
  flow("welcome", "data: read\nafter: [signup]");
  flow("refund", "data: read\nafter: [welcome, billing]");
  const p = plan();
  assert.equal(p.why.welcome, "runs after signup, which won't run");
  assert.ok(p.needs.some((n) => n.startsWith("mode full to run signup, and then welcome (")), JSON.stringify(p.needs));

  const shared = "http://staging.invalid";
  assert.match(plan("--url", shared).modeWarning, /isn't local: edit will create, change and delete data there/);
  assert.equal(plan("--url", shared, "--mode", "read-only").modeWarning, null);
  assert.equal(plan("--url", shared, "--only", "look").modeWarning, null, "nothing here writes");
  assert.equal(p.modeWarning, null, "a local app");

  writeFileSync(path.join(qaDir, "knowledge", "app.md"), "- `/orders/:id`: list, refund; not yet: another user's order\r\n- Billing (Stripe): not yet: invoices\r\n- **Settings** `/a/:id` page: not covered: avatar\r\n");
  assert.deepEqual(plan().gaps, ["/orders/:id: another user's order", "Billing: invoices", "**Settings** /a/:id page: avatar"]);

  // A flow that restarts the app without a way to do it stops the run, so it stops the plan too; not when it's left out.
  flow("reboot", "data: read\nrestart: before");
  assert.throws(() => plan(), /restart: before/);
  cfg((c) => ({ ...c, disabled: { reboot: "" } }));
  assert.match(plan().why.reboot, /switched off/);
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
    assert.match(b.out, /NOTHING TESTED/);
    assert.doesNotMatch(b.out, /GATE PASSED/);
    // Nothing to run: the app isn't needed either. CI can ask for a red build.
    flow("later");
    const strict = await run("--mode", "read-only", "--strict", "--url", "http://127.0.0.1:1");
    assert.equal(strict.code, 1, strict.out);
    assert.match(strict.out, /NOTHING TESTED/);

    // Compared with the last run that ran the flow, not with the two that skipped it.
    assert.equal(qa("flows", "--enable", "look").code, 0);
    const c = await run("--mode", "read-only");
    assert.equal(c.r.run.previousRun, path.basename(a.dir), c.out);
  } finally {
    app.close();
  }
});
