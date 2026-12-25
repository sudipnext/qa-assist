// Shared by the tests: one temp folder per test file, a throwaway repo and hand-made run dirs (no browser needed).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseBug } from "../src/knowledge.mjs";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const CLI = path.join(here, "..", "bin", "qagaze.mjs");

// Every test file (its own process) gets one temp folder, removed when the file ends, also when its tests failed.
// os.tmpdir() is that folder from here on, for the CLI, the apps and the browsers the tests start too. A test file
// that needs nothing else from here has `import "./helpers.mjs"`.
const TMP = mkdtempSync(path.join(os.tmpdir(), "qa-"));
process.env.TMPDIR = TMP;
process.on("exit", () => {
  try {
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    console.error(`left behind: ${e.message}`);
  }
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(1)); // a stopped run cleans up too

/** Runs the functions given to it at most `n` at a time: independent runs side by side, without a browser for each. */
export function atMost(n) {
  const waiting = [];
  let free = n;
  return async (fn) => {
    if (free) free--;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      if (waiting.length) waiting.shift()();
      else free++;
    }
  };
}

/** A real 1x1 image, so a browser can show it as a screenshot. */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** A repo with qagaze/ set up: { repo, qaDir, qa(...args) → { code, out }, bugs(), cfg(change), flow(id, front) }. */
export function makeRepo(name = "qagaze-test-") {
  const repo = mkdtempSync(path.join(os.tmpdir(), name));
  const qa = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } });
    return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
  };
  assert.equal(qa("init", "--dir", repo).code, 0);
  const qaDir = path.join(repo, "qagaze");
  const cfgPath = path.join(qaDir, "qa.config.json");
  const bugsDir = path.join(qaDir, "knowledge", "bugs");
  return {
    repo,
    qaDir,
    qa,
    /** The bug ledger by title. */
    bugs: () => Object.fromEntries(readdirSync(bugsDir).filter((n) => n.endsWith(".md")).map((n) => parseBug(readFileSync(path.join(bugsDir, n), "utf8"))).map((b) => [b.meta.title, b.meta])),
    cfg: (change) => {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (change) writeFileSync(cfgPath, JSON.stringify(change(cfg) ?? cfg, null, 2));
      return JSON.parse(readFileSync(cfgPath, "utf8"));
    },
    /** A flow spec with one step, and its stamped script unless `built` is false. */
    flow: (id, front = "", { built = true } = {}) => {
      writeFileSync(path.join(qaDir, "flows", `${id}.md`), `---\nid: ${id}\ntitle: ${id} works\n${front}${front && "\n"}---\n## Steps\n1. Open home\n`);
      if (!built) return;
      writeFileSync(path.join(qaDir, "scripts", `${id}.flow.mjs`), `import { flow, step, env } from "../lib/qa.mjs";\nexport default flow("${id}", async ({ page }) => {\n  await step("1. Open home", async () => { await page.goto(env.url("/")); });\n});\n`);
      const r = qa("stamp", id);
      assert.equal(r.code, 0, r.out);
    },
  };
}

const step = (index, name, status) => ({ index, name, specStep: index, status, ms: 100, error: status === "failed" ? "expected Settings to be visible" : undefined, screenshot: `screens/x/${index}.png`, console: [], failedRequests: [], snaps: [], notes: [] });

/** A judged run dir. flows: { id: "passed" | "failed" | "skipped" }; n orders the runs in time. */
export function makeRun(qaDir, n, { flows, findings = [], verdict, checklist }) {
  const id = `20261220-10000${n}-abc123${n}`;
  const runDir = path.join(qaDir, "reports", "runs", id);
  mkdirSync(path.join(runDir, "screens", "x"), { recursive: true });
  for (const i of [1, 2]) writeFileSync(path.join(runDir, "screens", "x", `${i}.png`), PIXEL);
  const shaped = Object.entries(flows).map(([fid, status]) => ({ id: fid, title: `${fid} works`, status, ms: 200, trace: [], steps: status === "skipped" ? [] : [step(1, "1. Open home", "passed"), step(2, "2. Look around", status)] }));
  const count = (s) => shaped.filter((f) => f.status === s).length;
  const results = {
    schema: 1,
    run: { id, startedAt: `2026-12-20T10:00:0${n}.000Z`, repo: "demo", sha: `abc123${n}def4567890`, mode: "functional", tool: "test", frozen: true, reuse: false, env: {}, notBuilt: [] },
    gate: { status: count("failed") ? "failed" : "passed", total: shaped.length, passed: count("passed"), failed: count("failed"), skipped: count("skipped"), stopped: 0 },
    flows: shaped, notRun: [], network: [], console: [], diff: null,
  };
  writeFileSync(path.join(runDir, "results.json"), JSON.stringify(results));
  writeFileSync(path.join(qaDir, "reports", "latest.txt"), id);
  judge(runDir, {
    judgedBy: "test", verdict: verdict ?? (count("failed") ? "fail" : findings.length ? "pass-with-issues" : "pass"), summary: "Test run.", findings, checklist,
    steps: shaped.flatMap((f) => f.steps.map((s) => ({ flow: f.id, step: s.index, verdict: s.status === "failed" ? "fail" : "ok", matches_spec: "yes", spec_reason: "as the spec says" }))),
  });
  return { id, runDir };
}
export function judge(runDir, change) {
  const file = path.join(runDir, "judgments.json");
  let prev = {};
  try {
    prev = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  writeFileSync(file, JSON.stringify({ ...prev, ...change }));
}

export const finding = (id, severity, title, more = {}) => ({ id, severity, category: "ux", source: "agent", title, flow: "login", step: 1, evidence: ["screens/x/1.png"], ...(severity === "blocker" || severity === "major" ? { impact: "It hurts.", expected: "This.", actual: "That." } : {}), ...more });
