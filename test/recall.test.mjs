// qa-assist recall and knowledge --check: a fixture knowledge store, no k6, no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint, formatBug, parseBug, updateLedger } from "../src/knowledge.mjs";
import { fileMatches, mentionedRoutes, referencedPaths, routeMatches } from "../src/recall.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qa-assist.mjs");
const FIXTURE = path.join(here, "fixtures", "repo");

function setup() {
  const repo = mkdtempSync(path.join(os.tmpdir(), "qa-assist-recall-"));
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  const ok = (...args) => {
    const r = qa(...args);
    assert.equal(r.status, 0, `${args.join(" ")}\n${r.stdout}${r.stderr}`);
    return r.stdout;
  };
  ok("init", "--dir", repo);
  const qaDir = path.join(repo, "qa-assist");
  cpSync(path.join(FIXTURE, "flows"), path.join(qaDir, "flows"), { recursive: true });
  cpSync(path.join(FIXTURE, "scripts"), path.join(qaDir, "scripts"), { recursive: true });
  const write = (rel, text) => {
    const p = path.join(qaDir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  return { repo, qaDir, qa, ok, write };
}

const runId = (n) => `20261201-10${String(n).padStart(4, "0")}-abc${n}`;

/** A run dir with results.json; flows: { id: "passed" | "failed" }. */
function writeRun(qaDir, n, flows) {
  const id = runId(n);
  const dir = path.join(qaDir, "reports", "runs", id);
  mkdirSync(dir, { recursive: true });
  const shaped = Object.entries(flows).map(([fid, status]) => ({
    id: fid,
    title: fid,
    status,
    steps: [{ index: 1, name: "1. Open home", status: "passed" }, { index: 2, name: `2. Step of run ${n}`, status: status === "failed" ? "failed" : "passed", error: status === "failed" ? "expected Settings to be visible" : undefined }],
  }));
  const failed = shaped.some((f) => f.status === "failed");
  const results = { schema: 1, run: { id, startedAt: `2026-12-01T10:${String(n).padStart(2, "0")}:00.000Z`, frozen: true }, gate: { status: failed ? "failed" : "passed" }, flows: shaped, notRun: [], network: [], console: [] };
  writeFileSync(path.join(dir, "results.json"), JSON.stringify(results));
  return { id, dir, results };
}

function bugFile(qaDir, meta) {
  const dir = path.join(qaDir, "knowledge", "bugs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${meta.id}.md`), formatBug({ severity: "major", category: "product-bug", seenCount: 1, fixedIn: null, ...meta }, `# ${meta.title}\n`));
}

const decision = (qaDir, id, kind, match, extra = "") =>
  writeFileSync(path.join(qaDir, "knowledge", "decisions", `${id}.md`), `---\nid: ${id}\nkind: ${kind}\nmatch: ${JSON.stringify(match)}\nreason: "${id} reason"\nby: test\ndate: 2026-12-01\n${extra}---\n`);

test("recall: by flow, route, files and --changed, from a fixture knowledge store", () => {
  const { repo, qaDir, qa, ok, write } = setup();
  const seen = (n) => ({ run: runId(n), date: `2026-12-01T10:0${n}:00.000Z`, sha: null });
  bugFile(qaDir, { id: "aaaaaaaaaaa1", title: "Settings heading missing", status: "open", flows: ["settings"], lastSeen: seen(4) });
  bugFile(qaDir, { id: "aaaaaaaaaaa2", title: "Settings save spinner never stops", status: "regressed", severity: "blocker", flows: ["settings"], lastSeen: seen(3) });
  bugFile(qaDir, { id: "aaaaaaaaaaa3", title: "Old settings crash", status: "fixed", flows: ["settings"], lastSeen: seen(1), fixedIn: runId(2) });
  bugFile(qaDir, { id: "aaaaaaaaaaa4", title: "Login button misaligned", status: "open", flows: ["login"], lastSeen: seen(2) });
  bugFile(qaDir, { id: "aaaaaaaaaaa5", title: "Settings label by design", status: "wontfix", flows: ["settings"], lastSeen: seen(2) });
  decision(qaDir, "spinner-ok", "accept-until", { fingerprint: "aaaaaaaaaaa2" }, "expires: 2999-01-01\n");
  decision(qaDir, "login-only", "ignore", { title: "misaligned", flows: ["login"] });
  decision(qaDir, "old-rule", "accept-until", { title: "settings" }, "expires: 2001-01-01\n");
  write("knowledge/flows/settings.md", "---\nroutes: [/settings]\n---\n<!-- comment -->\n- The Save button is `button[type=submit]`; wait for the toast.\n- A tour pops up on first visit: close it with Escape.\n");
  write("knowledge/flows/login.md", "---\nfiles:\n  - src/auth/\n  - src/pages/login.tsx\n---\n- Sign-in takes ~4 s on a cold start.\n");
  write("knowledge/flows/smoke.md", "---\nroutes: [\"/deck/:id\"]\n---\n- Home is slow.\n");
  write("knowledge/lessons.md", "# Lessons\n<!-- header -->\n- Cookie banner: click Accept first.\n- Test users reset nightly.\n");
  for (let n = 1; n <= 4; n++) writeRun(qaDir, n, { settings: n % 2 ? "passed" : "failed", login: "passed" });

  // By flow id: open + regressed bugs of that flow (regressed first), decisions that apply, notes, the last 3 results, lessons.
  let out = ok("recall", "settings");
  assert.match(out, /^# QA recall: flow settings/);
  assert.match(out, /## Open bugs \(2\)\n- \*\*regressed\*\* blocker: Settings save spinner never stops \(settings\) · last seen 20261201-100003-abc3 2026-12-01 · `aaaaaaaaaaa2`\n- \*\*open\*\* major: Settings heading missing/);
  assert.doesNotMatch(out, /Old settings crash|Login button|by design/, "fixed, wontfix and other flows' bugs are left out");
  assert.match(out, /## Decisions that apply \(1\)\n- `spinner-ok` accept-until until 2999-01-01: spinner-ok reason \(fingerprint aaaaaaaaaaa2\)/);
  assert.doesNotMatch(out, /login-only|old-rule/, "other flows' and expired decisions are left out");
  assert.match(out, /Notes \(`knowledge\/flows\/settings.md`\):\n- The Save button/);
  assert.doesNotMatch(out, /comment/);
  assert.match(out, /- 2026-12-01 10:04 `20261201-100004-abc4`: failed · gate failed · failed: 2. Step of run 4\n- 2026-12-01 10:03 `20261201-100003-abc3`: passed · gate passed\n- 2026-12-01 10:02/);
  assert.doesNotMatch(out, /100001-abc1/, "only the last 3 results");
  assert.match(out, /## Lessons \(`knowledge\/lessons.md`\)\n# Lessons\n- Cookie banner/);

  // --json for tooling.
  const j = JSON.parse(ok("recall", "settings", "--json"));
  assert.deepEqual(j.flows.map((f) => f.id), ["settings"]);
  assert.deepEqual(j.bugs.map((b) => b.id), ["aaaaaaaaaaa2", "aaaaaaaaaaa1"]);
  assert.equal(j.results.settings.length, 3);

  // By route: front matter first (settings: routes), spec/script mentions next (login's script opens /login,
  // so does settings'); route patterns with :params.
  out = ok("recall", "--route", "/settings/profile");
  assert.match(out, /\*\*Flows:\*\* settings \(routes: \/settings\) · after-settings \(spec mentions \/settings\)/);
  out = JSON.parse(ok("recall", "--route", "/login", "--json"));
  assert.ok(out.flows.find((f) => f.id === "login").by.some((b) => /mentions \/login/.test(b)), JSON.stringify(out.flows));
  out = JSON.parse(ok("recall", "--route", "/deck/42?x=1", "--json"));
  assert.deepEqual(out.flows.map((f) => [f.id, f.by]), [["smoke", ["routes: /deck/:id"]]]);
  out = ok("recall", "--route", "/nowhere");
  assert.match(out, /No flow matches\. Flows: after-settings, login, relogin, settings, smoke/);

  // By files: front matter dirs and files, then paths the spec mentions.
  writeFileSync(path.join(qaDir, "flows", "relogin.md"), `${readFileSync(path.join(qaDir, "flows", "relogin.md"), "utf8")}\n## Notes for the agent\n- The form lives in src/components/ReloginForm.tsx\n`);
  out = JSON.parse(ok("recall", "--files", "src/auth/session.ts", "src/components/ReloginForm.tsx", "--json"));
  assert.deepEqual(Object.fromEntries(out.flows.map((f) => [f.id, f.by])), { login: ["files: src/auth/"], relogin: ["spec mentions src/components/ReloginForm.tsx"] });

  // --changed: files changed since the merge base with main (committed, uncommitted, untracked).
  const g = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "src", "pages"), { recursive: true });
  writeFileSync(path.join(repo, "src", "pages", "login.tsx"), "x");
  g("add", "-A");
  g("commit", "-qm", "base");
  g("checkout", "-qb", "feature");
  writeFileSync(path.join(repo, "src", "pages", "login.tsx"), "y");
  out = ok("recall", "--changed");
  assert.match(out, /^# QA recall: 1 changed file\(s\) vs main/);
  assert.match(out, /\*\*Flows:\*\* login \(files: src\/pages\/login.tsx\)/);
  assert.match(out, /Login button misaligned/);
  assert.match(out, /`login-only` ignore: login-only reason/);
  assert.equal(qa("recall", "--changed", "--base", "nope").status, 2);

  // Usage errors.
  assert.equal(qa("recall").status, 2);
  assert.equal(qa("recall", "nope").status, 2);
  assert.equal(qa("recall", "settings", "--route", "/x").status, 2);
});

test("recall: the brief stays under knowledge.recallLines with a huge store", () => {
  const { qaDir, ok, write } = setup();
  const flows = ["settings", "login", "smoke", "relogin", "after-settings"];
  for (let i = 0; i < 400; i++) bugFile(qaDir, { id: `b${String(i).padStart(11, "0")}`, title: `Bug number ${i}`, status: i % 3 ? "open" : "regressed", flows: [flows[i % 5]], lastSeen: { run: runId(1), date: "2026-12-01T10:00:00.000Z" } });
  for (let i = 0; i < 60; i++) decision(qaDir, `rule-${i}`, "ignore", { title: `thing ${i}` });
  for (const f of flows) write(`knowledge/flows/${f}.md`, Array.from({ length: 300 }, (_, i) => `- ${f} note line ${i}`).join("\n"));
  write("knowledge/lessons.md", Array.from({ length: 500 }, (_, i) => `- lesson ${i}`).join("\n"));
  for (let n = 1; n <= 30; n++) writeRun(qaDir, n, Object.fromEntries(flows.map((f) => [f, "failed"])));

  const count = (s) => s.replace(/\n$/, "").split("\n").length;
  let out = ok("recall", "settings");
  assert.ok(count(out) <= 150, `${count(out)} lines`);
  assert.match(out, /- … \d+ more: `qa-assist bugs --status open,regressed`/);
  assert.match(out, /… \d+ more lines: `qa-assist recall settings`/);
  assert.match(out, /first \d+ of 500 lines/);
  out = ok("recall", ...flows);
  assert.ok(count(out) <= 150, `${count(out)} lines`);
  for (const f of flows) assert.match(out, new RegExp(`## Flow ${f}:`), `every flow gets its results line (${f})`);
  out = ok("recall", ...flows, "--lines", "40");
  assert.ok(count(out) <= 40, `${count(out)} lines`);
  assert.match(out, /Not shown \(no room\)|cut at 40 lines/);
  write("qa.config.json", JSON.stringify({ ...JSON.parse(readFileSync(path.join(qaDir, "qa.config.json"), "utf8")), knowledge: { recallLines: 60 } }));
  assert.ok(count(ok("recall", "settings")) <= 60);
});

test("update: NOTES.md becomes knowledge/lessons.md; the knowledge layout is added, never overwritten", () => {
  const { qaDir, ok } = setup();
  const k = (...p) => path.join(qaDir, "knowledge", ...p);
  for (const f of ["lessons.md", "app.md", "flows"]) assert.ok(existsSync(k(f)), `init creates knowledge/${f}`);
  assert.ok(!existsSync(path.join(qaDir, "NOTES.md")), "init no longer creates NOTES.md");
  assert.equal(readFileSync(k("lessons.md"), "utf8").split("\n").filter(Boolean).length, 3, "a 3-line header");

  // A repo from before 0.6: NOTES.md, no lessons.md / app.md / flows/.
  rmSync(k("lessons.md"));
  rmSync(k("app.md"));
  rmSync(k("flows"), { recursive: true });
  writeFileSync(path.join(qaDir, "NOTES.md"), "# QA notes\n- Close the tour first.\n");
  let out = ok("update");
  assert.match(out, /NOTES.md → knowledge\/lessons.md/);
  assert.match(out, /\+ knowledge\/app.md/);
  assert.match(out, /\+ knowledge\/flows\/.gitkeep/);
  assert.doesNotMatch(out, /\+ knowledge\/lessons.md/);
  assert.equal(readFileSync(k("lessons.md"), "utf8"), "# QA notes\n- Close the tour first.\n");
  assert.ok(!existsSync(path.join(qaDir, "NOTES.md")));

  // Both exist: both are left, and update says so. Nothing in knowledge/ is overwritten (init --force neither).
  writeFileSync(path.join(qaDir, "NOTES.md"), "# newer notes\n");
  writeFileSync(k("app.md"), "# my map\n");
  out = ok("update");
  assert.match(out, /NOTES.md and knowledge\/lessons.md both exist: left both/);
  assert.equal(readFileSync(path.join(qaDir, "NOTES.md"), "utf8"), "# newer notes\n");
  assert.equal(readFileSync(k("lessons.md"), "utf8"), "# QA notes\n- Close the tour first.\n");
  ok("init", "--dir", path.dirname(qaDir), "--force");
  assert.equal(readFileSync(k("app.md"), "utf8"), "# my map\n");
  assert.equal(readFileSync(k("lessons.md"), "utf8"), "# QA notes\n- Close the tour first.\n");
});

test("knowledge --check: the to-do list, and --apply archives old fixed bugs (they come back if found again)", () => {
  const { repo, qaDir, qa, ok, write } = setup();
  for (let n = 1; n <= 15; n++) writeRun(qaDir, n, { settings: "passed" });
  const seen = { run: runId(1), date: "2026-12-01T10:01:00.000Z" };
  // The finding run 16 will report again: its fingerprint is the old bug's id.
  const finding = { id: "F1", severity: "major", category: "product-bug", source: "agent", title: "Settings heading missing", flow: "settings", step: 2 };
  const oldFp = fingerprint(finding, { flows: [] });
  bugFile(qaDir, { id: oldFp, title: "Settings heading missing", status: "fixed", flows: ["settings"], lastSeen: seen, fixedIn: runId(2) });
  bugFile(qaDir, { id: "bbbbbbbbbbb2", title: "Recently fixed", status: "fixed", flows: ["settings"], lastSeen: seen, fixedIn: runId(10) });
  bugFile(qaDir, { id: "bbbbbbbbbbb3", title: "Still open", status: "open", flows: ["settings"], lastSeen: seen });
  decision(qaDir, "gone-by-now", "accept-until", { title: "x" }, "expires: 2001-01-01\n");
  decision(qaDir, "still-good", "accept-until", { title: "y" }, "expires: 2999-01-01\n");
  mkdirSync(path.join(repo, "src", "auth"), { recursive: true });
  writeFileSync(path.join(repo, "src", "auth", "session.ts"), "x");
  write("knowledge/flows/settings.md", "---\nfiles: [src/auth/session.ts, src/old/]\n---\n- Uses `src/auth/session.ts` and `src/pages/gone.tsx`; button is `button.primary`, route `/settings`, see `flows/settings.md`.\n");
  write("knowledge/flows/old-flow.md", "- notes for a flow that was deleted\n");
  write("knowledge/lessons.md", Array.from({ length: 81 }, (_, i) => `- lesson ${i}`).join("\n"));

  let out = ok("knowledge", "--check");
  assert.match(out, /^5 to do:/);
  assert.match(out, new RegExp(`\\[archive\\] bug ${oldFp} "Settings heading missing" fixed in ${runId(2)}, 13 runs ago`));
  assert.doesNotMatch(out, /Recently fixed|Still open/);
  assert.match(out, /\[expired-decision\] decision gone-by-now \(accept-until\) expired 2001-01-01/);
  assert.doesNotMatch(out, /still-good/);
  assert.match(out, /\[missing-file\] knowledge\/flows\/settings.md names files that are no longer in the repo: `src\/pages\/gone.tsx`, `src\/old`/);
  assert.doesNotMatch(out, /button\.primary|`\/settings`|session\.ts`,|flows\/settings\.md`/, "selectors, routes and existing paths aren't flagged");
  assert.match(out, /\[lessons-long\] knowledge\/lessons.md has 81 lines \(max 80\)/);
  assert.match(out, /\[orphan-notes\] knowledge\/flows\/old-flow.md: flow old-flow no longer exists/);
  const j = JSON.parse(ok("knowledge", "--check", "--json"));
  assert.deepEqual(j.todo.map((t) => t.kind).sort(), ["archive", "expired-decision", "lessons-long", "missing-file", "orphan-notes"]);
  assert.deepEqual(j.archived, []);
  assert.ok(existsSync(path.join(qaDir, "knowledge", "bugs", `${oldFp}.md`)), "--check alone changes nothing");

  // --apply: only the archive move.
  out = ok("knowledge", "--check", "--apply");
  assert.match(out, new RegExp(`archived knowledge/bugs/${oldFp}.md → knowledge/archive/${oldFp}.md`));
  assert.match(out, /^4 to do:/m);
  assert.ok(!existsSync(path.join(qaDir, "knowledge", "bugs", `${oldFp}.md`)));
  assert.ok(existsSync(path.join(qaDir, "knowledge", "archive", `${oldFp}.md`)));
  assert.match(ok("knowledge"), /bugs: 1 open · 0 regressed · 0 flaky · 0 wontfix · 1 fixed · 1 archived/);
  assert.equal(qa("knowledge", "--apply").status, 2, "--apply goes with --check");

  // Found again: the archived bug comes back to knowledge/bugs as regressed.
  const run = writeRun(qaDir, 16, { settings: "failed" });
  updateLedger({ qaDir, runDir: run.dir, results: run.results, judgments: { findings: [finding] } });
  const back = parseBug(readFileSync(path.join(qaDir, "knowledge", "bugs", `${oldFp}.md`), "utf8")).meta;
  assert.equal(back.status, "regressed");
  assert.equal(back.firstSeen, undefined, "it's the archived file, not a new bug");
  assert.ok(!existsSync(path.join(qaDir, "knowledge", "archive", `${oldFp}.md`)));
});

test("recall helpers: route and file matching, mentioned routes, referenced paths", () => {
  assert.ok(routeMatches("/settings", "/settings/profile"));
  assert.ok(routeMatches("/settings/profile", "/settings"));
  assert.ok(routeMatches("/settings/", "/settings?tab=1"));
  assert.ok(!routeMatches("/settings", "/settingsx"));
  assert.ok(!routeMatches("/", "/settings"), "/ only matches /");
  assert.ok(routeMatches("/", "/"));
  assert.ok(routeMatches("/deck/:id", "/deck/42/edit"));
  assert.ok(routeMatches("/deck/[id]", "/deck/42"));
  assert.ok(!routeMatches("/deck/:id", "/decks"));
  assert.ok(fileMatches("src/auth/", "src/auth/a.ts"));
  assert.ok(fileMatches("src/auth", "src/auth/a.ts"));
  assert.ok(!fileMatches("src/auth", "src/authx.ts"));
  assert.ok(fileMatches("src/**/*.tsx", "src/pages/a/b.tsx"));
  assert.ok(!fileMatches("src/*.tsx", "src/pages/b.tsx"));
  assert.deepEqual([...mentionedRoutes('1. Open /settings/profile.\nawait page.goto(env.url("/login")); toHaveURL(/\\/dashboard/); see https://x.com/a and and/or ../lib/qa.js; Open / first')].sort(), ["/", "/dashboard", "/login", "/settings/profile"]);
  assert.deepEqual(referencedPaths("`src/a.ts` `README.md` `button.primary` `/settings` `text=Save` `npm run dev` `src/*.ts` `https://x/y` `lib/`").sort(), ["README.md", "lib/", "src/a.ts"]);
});
