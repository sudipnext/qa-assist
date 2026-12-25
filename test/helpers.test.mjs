// The tests' own helpers: what a test file makes in the temp folder is gone when it ends, however it ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { atMost, here } from "./helpers.mjs";

test("a test file's temp folder goes with it, also when a test fails or the run is stopped", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "own-"));
  const temp = mkdtempSync(path.join(os.tmpdir(), "temp-"));
  const file = path.join(dir, "x.test.mjs");
  writeFileSync(file, `import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import ${JSON.stringify(pathToFileURL(path.join(here, "helpers.mjs")).href)};
test("fails", async () => {
  console.log("made", mkdtempSync(os.tmpdir() + "/left-"));
  if (process.env.HANG) await new Promise((resolve) => setTimeout(resolve, 60_000));
  throw new Error("no");
});
`);
  for (const HANG of ["", "1"]) {
    const env = { ...process.env, TMPDIR: temp, HANG };
    delete env.NODE_TEST_CONTEXT; // a run of its own, not a part of this one
    const p = spawn(process.execPath, [file], { env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => {
      out += d;
      if (HANG && /made .*left-/.test(out)) p.kill("SIGTERM");
    });
    const code = await new Promise((resolve) => p.on("close", resolve));
    assert.match(out, new RegExp(`made ${temp}/qa-\\w+/left-`));
    assert.notEqual(code, 0);
    assert.deepEqual(readdirSync(temp), []);
  }
});

test("atMost(2): two at a time, in order, and a failure frees its place", async () => {
  const turn = atMost(2);
  let now = 0;
  let most = 0;
  const seen = [];
  const run = (n) =>
    turn(async () => {
      most = Math.max(most, ++now);
      seen.push(n);
      await new Promise((resolve) => setTimeout(resolve, 5));
      now--;
      if (n === 1) throw new Error("no");
      return n;
    });
  const all = await Promise.allSettled([1, 2, 3, 4, 5].map(run));
  assert.deepEqual(all.map((r) => r.value ?? "failed"), ["failed", 2, 3, 4, 5]);
  assert.deepEqual([most, seen], [2, [1, 2, 3, 4, 5]]);
});
