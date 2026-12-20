// Decisions: qa-assist decide / decisions, and how qa-assist report applies them (suppression, the gate,
// expiry, the ledger). Hand-made run dirs (results.json + judgments.json): no k6, no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkDecision, matchDecision, ruleFindings, today } from "../src/decisions.mjs";
import { fingerprint, parseBug } from "../src/knowledge.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "bin", "qa-assist.mjs");
const FUTURE = "2999-12-31";
const PAST = "2001-01-01";

function step(index, name, status, error) {
  return { index, name, specStep: index, status, ms: 100, error, screenshot: `screens/x/${index}.jpg`, console: [], failedRequests: [], snaps: [], notes: [] };
}

/** A judged run dir; flows: { id: "passed" | "failed" }. Points reports/latest.txt at it. */
function makeRun(qa, n, { flows, findings, verdict }) {
  const id = `20261220-11000${n}-def456${n}`;
  const runDir = path.join(qa, "reports", "runs", id);
  mkdirSync(path.join(runDir, "screens", "x"), { recursive: true });
  for (let i = 1; i <= 2; i++) writeFileSync(path.join(runDir, "screens", "x", `${i}.jpg`), "jpg");
  const shaped = Object.entries(flows).map(([fid, status]) => ({
    id: fid,
    title: fid,
    status,
    ms: 200,
    steps: status === "failed" ? [step(1, "1. Open home", "passed"), step(2, "2. Open settings", "failed", "expected element to be visible: locator 'text=Settings'")] : [step(1, "1. Open home", "passed"), step(2, "2. Look around", "passed")],
    trace: [],
  }));
  const failed = shaped.some((f) => f.status === "failed");
  const results = {
    schema: 1,
    run: { id, startedAt: `2026-12-20T11:00:0${n}.000Z`, repo: "demo", sha: `def456${n}abc`, mode: "functional", tool: "test", frozen: true, env: {}, notBuilt: [] },
    gate: { status: failed ? "failed" : "passed", total: shaped.length, passed: shaped.filter((f) => f.status === "passed").length, failed: failed ? 1 : 0, skipped: 0, stopped: 0 },
    flows: shaped,
    notRun: [],
    network: [],
    console: [],
    diff: null,
  };
  writeFileSync(path.join(runDir, "results.json"), JSON.stringify(results));
  writeFileSync(path.join(runDir, "summary.md"), `# QA run ${id}\n\n- Gate: ${results.gate.status}\n`);
  writeJudgments(runDir, { verdict, findings, steps: shaped.flatMap((f) => f.steps.map((s) => ({ flow: f.id, step: s.index, verdict: s.status === "failed" ? "fail" : "ok", matches_spec: "yes", spec_reason: "as the spec says" }))) });
  writeFileSync(path.join(qa, "reports", "latest.txt"), id);
  return { runDir, id, results };
}

function writeJudgments(runDir, { verdict, findings, steps }) {
  const file = path.join(runDir, "judgments.json");
  const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ judgedBy: "test", summary: "Test run.", ...prev, ...(verdict ? { verdict } : {}), ...(findings ? { findings } : {}), ...(steps ? { steps } : {}) }));
}

const settingsCheck = { id: "F1", severity: "major", category: "product-bug", source: "check", title: "Settings link missing", flow: "settings", step: 2, evidence: ["screens/x/2.jpg"] };
const avatar = { id: "F2", severity: "minor", category: "visual", source: "agent", title: "Avatar is blurry on the profile page", flow: "login", step: 1, evidence: ["screens/x/1.jpg"] };
const cdn404 = { id: "F3", severity: "minor", category: "network", source: "network", title: "Avatar image request fails", flow: "login", detail: "GET https://cdn.example.com/avatar.png → 404" };
const keyWarning = { id: "F4", severity: "minor", category: "console", source: "console", title: "Warning: each child in a list needs a key", flow: "login" };

test("decisions: decide by run:finding and fingerprint, title/url rules, suppression, gate, expiry, ledger wontfix", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "qa-assist-decisions-"));
  const qa = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  const ok = (...args) => {
    const r = qa(...args);
    assert.equal(r.status, 0, `${args.join(" ")}\n${r.stdout}${r.stderr}`);
    return r.stdout;
  };
  ok("init", "--dir", repo);
  const qaDir = path.join(repo, "qa-assist");
  const decDir = path.join(qaDir, "knowledge", "decisions");
  const bugsDir = path.join(qaDir, "knowledge", "bugs");
  assert.ok(existsSync(path.join(decDir, ".gitkeep")), "init creates knowledge/decisions/.gitkeep");
  const bug = (fp) => parseBug(readFileSync(path.join(bugsDir, `${fp}.md`), "utf8")).meta;
  const decisionFiles = () => readdirSync(decDir).filter((n) => n.endsWith(".md")).sort();
  const judgments = (runDir) => JSON.parse(readFileSync(path.join(runDir, "judgments.json"), "utf8"));

  // Run 1: a failed check, an agent finding, a network and a console finding. No decisions yet.
  const run1 = makeRun(qaDir, 1, { flows: { login: "passed", settings: "failed" }, findings: [settingsCheck, avatar, cdn404, keyWarning], verdict: "fail" });
  let out = ok("report", run1.runDir);
  assert.doesNotMatch(out, /decisions:/, "no decisions, no decisions line");
  const fp = Object.fromEntries([settingsCheck, avatar, cdn404, keyWarning].map((f) => [f.id, fingerprint(f, run1.results)]));
  assert.equal(bug(fp.F2).status, "open");

  // decide <run>:<finding id> (latest:F2) → intended: file written, the bug is wontfix right away.
  out = ok("decide", "latest:F2", "--kind", "intended", "--reason", "Low-res avatars are by design", "--by", "Sudip");
  assert.match(out, /recorded decision avatar-is-blurry-on-the-profile-page \(intended\)/);
  assert.match(out, new RegExp(`bug ${fp.F2}: open → wontfix`));
  const d2 = parseBug(readFileSync(path.join(decDir, "avatar-is-blurry-on-the-profile-page.md"), "utf8"));
  assert.deepEqual(d2.meta, { id: "avatar-is-blurry-on-the-profile-page", kind: "intended", title: avatar.title, match: { fingerprint: fp.F2 }, reason: "Low-res avatars are by design", by: "Sudip", date: today() });
  assert.equal(bug(fp.F2).status, "wontfix");
  assert.equal(bug(fp.F2).decision, "avatar-is-blurry-on-the-profile-page");
  // The same finding again by run id and position updates that decision instead of adding one.
  out = ok("decide", `${run1.id}:2`, "--kind", "intended", "--reason", "Low-res avatars are by design (v2)", "--by", "Sudip");
  assert.match(out, /updated decision avatar-is-blurry-on-the-profile-page/);
  assert.equal(decisionFiles().length, 1);

  // decide <fingerprint> on the failed check → ignore. Recorded, but the check is never suppressed.
  out = ok("decide", fp.F1, "--kind", "ignore", "--reason", "Settings moves next sprint", "--id", "settings-link");
  assert.match(out, /recorded decision settings-link \(ignore\)/);
  // decide by url regex (network/console findings) and by title regex, one of them already expired.
  ok("decide", "--url", "cdn\\.example\\.com/avatar", "--kind", "accept-until", "--expires", FUTURE, "--reason", "CDN migration in progress");
  out = ok("decide", "--title", "^warning: each child", "--category", "console", "--kind", "accept-until", "--expires", PAST, "--reason", "React upgrade");
  assert.match(out, /already past/);

  // Usage errors.
  assert.equal(qa("decide", "latest:F2", "--kind", "accept-until", "--reason", "x").status, 2, "accept-until needs --expires");
  assert.equal(qa("decide", "latest:F9", "--kind", "intended", "--reason", "x").status, 2, "unknown finding id");
  assert.equal(qa("decide", "latest:F2", "--kind", "nope", "--reason", "x").status, 2);
  assert.equal(qa("decide", "latest:F2", "--kind", "intended").status, 2, "--reason required");
  assert.equal(qa("decide", "--title", "(", "--kind", "intended", "--reason", "x").status, 2, "bad regex");

  // qa-assist decisions: listed, the expired one flagged.
  out = ok("decisions");
  assert.match(out, /settings-link {2}ignore {7}fingerprint /);
  assert.match(out, /title-matches-warning-each-child {2}accept-until .*title \/\^warning: each child\/.*EXPIRED 2001-01-01/);
  const listed = JSON.parse(ok("decisions", "--json"));
  assert.equal(listed.length, 4);
  assert.deepEqual(listed.filter((d) => d.expired).map((d) => d.kind), ["accept-until"]);
  assert.ok(listed.every((d) => d.file.startsWith("knowledge/decisions/")));

  // Re-report run 1: F2 (fingerprint) and F3 (url) are suppressed; F1 is a check: shown with its decision,
  // not suppressed; F4's decision expired: counted, and listed to review.
  writeFileSync(path.join(run1.runDir, "report.md"), "# QA: demo: Fail\n\nSettings is broken.\n\nFull report: x/report.html\n");
  out = ok("report", run1.runDir);
  assert.match(out, /decisions: 2 findings accepted by decisions \(not counted\) · 1 failed check with a decision \(still counted: the gate is facts\) · 1 decision to review/);
  assert.match(out, /decision to review: .*expired 2001-01-01/);
  let j = judgments(run1.runDir);
  assert.equal(j.findings[1].suppressed, "avatar-is-blurry-on-the-profile-page", "fingerprint decision");
  assert.match(j.findings[2].suppressed, /^url-matches-cdn-example-com-avatar/, "url regex decision");
  assert.equal(j.findings[0].decision, "settings-link", "the check carries its decision");
  assert.equal(j.findings[0].suppressed, undefined, "a failed check is never suppressed");
  assert.equal(j.findings[3].suppressed, undefined, "an expired decision doesn't match");
  // The gate never changes.
  assert.equal(JSON.parse(readFileSync(path.join(run1.runDir, "results.json"), "utf8")).gate.status, "failed");
  let html = readFileSync(path.join(run1.runDir, "report.html"), "utf8");
  assert.match(html, /Accepted by decisions \(2\)/);
  assert.match(html, /Decisions to review \(1\)/);
  assert.match(html, /blocker · major · minor · 2 accepted by decisions/);
  assert.match(html, /<div class="val">0 · 1 · 1<\/div>/, "the tally counts F1 (major) and F4 (minor) only");
  assert.match(html, /Decision \(not applied: a failed scripted check is never suppressed/);
  const md = readFileSync(path.join(run1.runDir, "report.md"), "utf8");
  assert.match(md, /<!-- qa-assist:decisions[\s\S]*\*\*Accepted by decisions:\*\*\n- \[Minor\] Avatar is blurry[\s\S]*- \[Minor\] Avatar image request fails \(login\): accepted until 2999-12-31: CDN migration[\s\S]*\*\*Failed checks with a decision[\s\S]*Settings link missing[\s\S]*\*\*Decisions to review:\*\*\n- `[^`]+` \(accept-until\) expired 2001-01-01[\s\S]*<!-- \/qa-assist:decisions -->\n\nFull report:/);
  assert.match(readFileSync(path.join(run1.runDir, "summary.md"), "utf8"), /<!-- qa-assist:decisions[\s\S]*2 findings accepted[\s\S]*Decisions to review/);
  ok("report", run1.runDir);
  assert.equal(readFileSync(path.join(run1.runDir, "report.md"), "utf8").match(/<!-- qa-assist:decisions/g).length, 1, "one block after re-reporting");

  // A decision never lets a failed gate pass: "pass" is refused even when every finding has a decision.
  writeJudgments(run1.runDir, { verdict: "pass-with-issues", findings: [settingsCheck, avatar, cdn404] });
  const refused = qa("report", run1.runDir);
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, /the gate failed/);
  writeJudgments(run1.runDir, { verdict: "fail", findings: [settingsCheck, avatar, cdn404, keyWarning] });
  ok("report", run1.runDir);

  // Ledger: intended / ignore → wontfix (the check too: it's the user's ruling); accept-until stays open.
  assert.equal(bug(fp.F1).status, "wontfix");
  assert.equal(bug(fp.F1).decision, "settings-link");
  assert.equal(bug(fp.F2).status, "wontfix");
  assert.equal(bug(fp.F3).status, "open");
  assert.equal(bug(fp.F4).status, "open");

  // Run 2, gate green: a suppressed major doesn't push the verdict ("pass" is allowed), title regex rule.
  ok("decide", "--title", "footer logo", "--category", "visual", "--kind", "ignore", "--reason", "Old logo until the rebrand");
  const footer = { id: "F1", severity: "major", category: "visual", source: "agent", title: "Footer logo is pixelated", flow: "login", step: 2 };
  const run2 = makeRun(qaDir, 2, { flows: { login: "passed", settings: "passed" }, findings: [footer, { ...avatar, id: "F2" }], verdict: "pass" });
  out = ok("report", run2.runDir);
  j = judgments(run2.runDir);
  assert.deepEqual(j.findings.map((f) => f.suppressed), ["title-matches-footer-logo", "avatar-is-blurry-on-the-profile-page"]);
  html = readFileSync(path.join(run2.runDir, "report.html"), "utf8");
  assert.match(html, /No findings outside the ones accepted by decisions\./);
  assert.equal(bug(fingerprint(footer, run2.results)).status, "wontfix");
  // Without the decision the same judgments are refused (pass + major).
  unlinkSync(path.join(decDir, "title-matches-footer-logo.md"));
  const noRule = qa("report", run2.runDir);
  assert.equal(noRule.status, 2);
  assert.match(noRule.stdout, /verdict "pass" with a major finding/);

  // Deleting a decision: the bug goes back to open the next time it's seen, and `suppressed` is removed.
  unlinkSync(path.join(decDir, "avatar-is-blurry-on-the-profile-page.md"));
  const run3 = makeRun(qaDir, 3, { flows: { login: "passed", settings: "passed" }, findings: [avatar], verdict: "pass-with-issues" });
  ok("report", run3.runDir);
  assert.equal(judgments(run3.runDir).findings[0].suppressed, undefined);
  assert.equal(bug(fp.F2).status, "open");
  assert.equal(bug(fp.F2).decision, undefined);
});

test("decisions: checkDecision, matchDecision, ruleFindings", () => {
  const results = { flows: [] };
  const mk = (meta, extra = {}) => {
    const { error, re } = checkDecision(meta);
    return { id: meta.id ?? "d", meta, error, re, active: !error && !extra.expired, expired: !!extra.expired, rel: "knowledge/decisions/d.md" };
  };
  assert.match(checkDecision({ kind: "later", match: { fingerprint: "a" } }).error, /kind/);
  assert.match(checkDecision({ kind: "intended" }).error, /match is missing/);
  assert.match(checkDecision({ kind: "intended", match: { category: "visual" } }).error, /needs fingerprint, title/);
  assert.match(checkDecision({ kind: "intended", match: { title: "x", colour: "red" } }).error, /unknown key colour/);
  assert.match(checkDecision({ kind: "accept-until", match: { title: "x" } }).error, /needs expires/);
  assert.match(checkDecision({ kind: "ignore", match: { url: "(" } }).error, /not a valid regex/);
  assert.equal(checkDecision({ kind: "ignore", match: { url: "a,b:c\\d" } }).error, null);

  const f = { severity: "minor", category: "visual", source: "agent", title: "Avatar is BLURRY", flow: "login" };
  const fp = fingerprint(f, results);
  assert.ok(matchDecision(mk({ kind: "intended", match: { fingerprint: fp } }), f, fp));
  assert.ok(!matchDecision(mk({ kind: "intended", match: { fingerprint: "000000000000" } }), f, fp));
  assert.ok(matchDecision(mk({ kind: "intended", match: { category: "visual", title: "avatar is blurry" } }), f, fp), "title regex is case-insensitive");
  assert.ok(!matchDecision(mk({ kind: "intended", match: { category: "content", title: "avatar" } }), f, fp), "category must agree");
  assert.ok(!matchDecision(mk({ kind: "intended", match: { title: "avatar", flows: ["checkout"] } }), f, fp), "flows narrow it");
  assert.ok(!matchDecision(mk({ kind: "intended", match: { url: "avatar" } }), f, fp), "url rules only match network / console findings");
  const net = { severity: "minor", category: "network", source: "network", title: "Image fails", detail: "GET https://cdn.example.com/a.png → 404" };
  assert.ok(matchDecision(mk({ kind: "ignore", match: { url: "cdn\\.example\\.com" } }), net, fingerprint(net, results)));
  assert.ok(!matchDecision(mk({ kind: "intended", match: { fingerprint: fp } }, { expired: true }), f, fp), "expired decisions don't match");

  const check = { ...f, source: "check" };
  const ruled = ruleFindings([mk({ id: "rx", kind: "ignore", match: { title: "avatar" } }), mk({ id: "fp", kind: "intended", match: { fingerprint: fp } })], [f, check, null], results);
  assert.equal(ruled[0].decision.id, "fp", "a fingerprint match wins over a regex");
  assert.equal(ruled[0].suppressed, true);
  assert.equal(ruled[1].suppressed, false, "a failed check is never suppressed");
  assert.equal(ruled[2], null);
});

test("front matter: one level of block mapping (hand-written decisions)", () => {
  const { meta } = parseBug("---\nid: x\nkind: intended\nmatch:\n  title: \"^Avatar, blurry\"\n  flows: [login]\nreason: by design\n---\nbody\n");
  assert.deepEqual(meta, { id: "x", kind: "intended", match: { title: "^Avatar, blurry", flows: ["login"] }, reason: "by design" });
});
