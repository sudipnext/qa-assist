// The bug ledger's rules, on hand-made results (no browser, no CLI): which findings are the same bug, what it
// takes to call one fixed, what re-judging a run changes, and what QAGaze leaves alone in a bug file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { buildRunOutputs } from "../src/collect.mjs";
import { loadDecisions, ruleFindings, WONTFIX_KINDS } from "../src/decisions.mjs";
import { applyDecision, fingerprint, formatBug, ledgerMarkdown, loadBugs, normalizeText, parseBug, updateLedger } from "../src/knowledge.mjs";
import { triageOf } from "../src/triage.mjs";
import "./helpers.mjs"; // its temp folder

const sha12 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** A qagaze/ folder and `report`: a run's results and judgments → its ledger, decisions applied as `qagaze report` does. */
function world() {
  const qaDir = path.join(mkdtempSync(path.join(os.tmpdir(), "qagaze-rules-")), "qagaze");
  mkdirSync(path.join(qaDir, "knowledge", "bugs"), { recursive: true });
  const report = (run, { findings = [], fixed, steps } = {}) => {
    const runDir = path.join(qaDir, "reports", "runs", run.results.run.id);
    mkdirSync(runDir, { recursive: true });
    const judged = steps ?? run.results.flows.flatMap((f) => f.steps.map((s) => ({ flow: f.id, step: s.index, verdict: "ok" })));
    const ruled = ruleFindings(loadDecisions(qaDir), findings, run.results, loadBugs(qaDir, { archived: true }));
    const decided = new Map(ruled.filter((r) => r && WONTFIX_KINDS.has(r.decision.meta.kind)).map((r) => [r.fingerprint, r.decision.id]));
    return updateLedger({ qaDir, runDir, results: run.results, judgments: { findings, steps: judged, fixed }, decided });
  };
  return {
    qaDir,
    report,
    bugs: () => [...loadBugs(qaDir).values()],
    status: (title) => [...loadBugs(qaDir).values()].find((b) => b.meta.title === title)?.meta.status,
    file: (id) => path.join(qaDir, "knowledge", "bugs", `${id}.md`),
    bugFile: (meta, body) => writeFileSync(path.join(qaDir, "knowledge", "bugs", `${meta.id}.md`), formatBug({ status: "open", severity: "major", seenCount: 1, fixedIn: null, ...meta }, body ?? `# ${meta.title}\n`)),
    decide: (id, kind, match, title) => {
      mkdirSync(path.join(qaDir, "knowledge", "decisions"), { recursive: true });
      writeFileSync(path.join(qaDir, "knowledge", "decisions", `${id}.md`), `---\nid: ${id}\nkind: ${kind}\n${title ? `title: ${JSON.stringify(title)}\n` : ""}match: ${JSON.stringify(match)}\nreason: r\n---\n`);
    },
  };
}

/** Results of run n (a minute apart). flows: { id: "passed" | "skipped" | { 2: "the error of step 2" } }. */
function run(n, flows, more = {}) {
  const shaped = Object.entries(flows).map(([id, x]) => {
    const errors = typeof x === "object" ? x : {};
    const steps = x === "skipped" ? [] : [1, 2, 3].map((i) => ({ index: i, name: `${i}. Step ${i}`, specStep: i, status: errors[i] ? "failed" : "passed", error: errors[i], screenshot: `screens/${id}/${i}.jpg` }));
    return { id, status: typeof x === "object" ? "failed" : x, steps };
  });
  const mm = String(n).padStart(2, "0");
  return { results: { run: { id: `20261220-10${mm}00-abc`, startedAt: `2026-12-20T10:${mm}:00.000Z`, kind: "run", ...more }, flows: shaped } };
}

/** Results of a run of one flow with these steps. bad: { name: error }; stop: the step it ended at, the last one that ran. */
function shop(n, names, { bad = {}, stop, more } = {}) {
  const r = run(n, { shop: "passed" }, more);
  const ran = stop ? names.slice(0, names.indexOf(stop) + 1) : names;
  const steps = ran.map((x, i) => ({ index: i + 1, name: `${i + 1}. ${x}`, specStep: i + 1, status: bad[x] ? "failed" : "passed", error: bad[x], screenshot: `screens/shop/${i + 1}.jpg` }));
  const failed = Object.keys(bad).length > 0;
  r.results.flows[0] = { id: "shop", status: failed ? "failed" : "passed", steps, trace: names.map((x, i) => ({ spec: i + 1, step: steps[i]?.index ?? null })) };
  return r;
}

/** Results of a crawl. pages: { "/path": null | "the error" }; every page is linked from the first one. */
function crawl(n, pages, { skipped = [], ...more } = {}, change = () => {}) {
  const r = run(n, {}, { kind: "crawl", ...more }).results;
  const urls = Object.keys(pages);
  const failed = urls.some((u) => pages[u]);
  r.flows = [{ id: "crawl", status: failed ? "failed" : "passed", error: failed ? "crawl: 1 broken link" : undefined, steps: urls.map((u, i) => ({ index: i + 1, name: `${i + 1}. ${u}`, specStep: i + 1, status: pages[u] ? "failed" : "passed", error: pages[u] ?? undefined, screenshot: `screens/crawl/${i}.jpg` })) }];
  r.crawl = { pages: urls.map((url, i) => ({ url, status: pages[url] ? 404 : 200, from: i ? urls[0] : null })), skipped };
  change(r);
  return { results: r };
}

const f = (title, more = {}) => ({ id: "F1", severity: "major", category: "product-bug", source: "agent", title, flow: "dash", step: 2, evidence: [], ...more });
const check = (title, more) => f(title, { source: "check", ...more });
const missing = (locator) => `expect(locator).toBeVisible() failed\n\nLocator:  ${locator}\nExpected: visible\nReceived: <element(s) not found>`;
const text = (got) => `expect(locator).toHaveText(expected) failed\n\nLocator:  locator('#amount')\nExpected: "$12.50"\nReceived: "${got}"\nTimeout:  400ms`;

// ------------------------------------------------------------------ the same bug, or another one

test("fingerprints: a failed check is its step and the element it names", () => {
  const id = (error, more) => fingerprint(check("x", more), run(1, { dash: { 2: error } }).results);
  assert.notEqual(id(missing("getByTestId('chart')")), id(missing("getByRole('button', { name: 'Export' })")), "another element in the same step");
  const click = (what) => `locator.click: Timeout 400ms exceeded.\nCall log:\n  - waiting for ${what}`;
  assert.notEqual(id(click("getByRole('button', { name: 'Save' })")), id(click("getByRole('button', { name: 'Export' })")), "the locator of a click timeout is in its call log");
  assert.equal(id(`page.waitForURL: Timeout 400ms exceeded.\n  waiting for navigation to "http://localhost:3000/a"`), id(`page.waitForURL: Timeout 900ms exceeded.\n  waiting for navigation to "http://127.0.0.1:4000/a"`), "the address of the run isn't part of it");
  assert.equal(id(text("$12.00")), id(text("$11.75"), { title: "reworded" }));
  // Two failures of one step (expect.soft): each finding names its own.
  const two = `soft assertion: ${text("$12.00")}\nsoft assertion: ${missing("locator('img.photo')")}`;
  assert.equal(id(two), id(two, { title: "y" }));
  assert.notEqual(id(two, { assertion: "toHaveText" }), id(two, { assertion: "locator('img.photo')" }));
});

test("fingerprints: a crawled page is its path, not its position, and an HTTP status is its class", () => {
  const id = (pages, step, more) => fingerprint(check("x", { flow: "crawl", step, ...more }), crawl(1, pages).results);
  const first = id({ "/": null, "/careers": "/careers: HTTP 404 (linked from /)" }, 2);
  assert.equal(id({ "/": null, "/blog": null, "/careers": "/careers: HTTP 404 (linked from /blog)" }, 3), first, "a new link before it changes nothing");
  assert.notEqual(id({ "/": null, "/careers": "/careers: HTTP 500 (linked from /)" }, 2), first);
  assert.notEqual(id({ "/blog/1": "/blog/1: HTTP 404" }, 1), id({ "/blog/2": "/blog/2: HTTP 404" }, 1), "two pages, two bugs");

  assert.notEqual(normalizeText("GET /api/orders returns 404"), normalizeText("GET /api/orders returns 500"));
  assert.equal(normalizeText("GET /api/orders returns 502"), normalizeText("GET /api/orders returns 500"));
  assert.equal(normalizeText("The list shows 432 items"), normalizeText("The list shows 512 items"), "other numbers don't count");
});

test("bugs filed by 0.6.0 keep their file, their decisions and their id", () => {
  const w = world();
  // How 0.6.0 made these ids: the first line of the error only, no status codes, the position of a crawled page.
  const oldCheck = sha12("dash|product-bug|step 2: expect(locator).tobevisible() failed");
  const oldTitle = sha12("dash|network|get /api/orders returns");
  const oldCrawl = sha12("crawl|product-bug|step 2: /careers: http (linked from /)");
  w.bugFile({ id: oldCheck, title: "Chart is missing", category: "product-bug", flows: ["dash"], priority: "p0" });
  w.bugFile({ id: oldTitle, title: "GET /api/orders returns 404", category: "network", flows: ["dash"] });
  w.bugFile({ id: oldCrawl, title: "Careers link is a 404", category: "product-bug", flows: ["crawl"] });
  w.decide("chart", "ignore", { fingerprint: oldCheck });

  const chart = check("Chart is missing");
  const gone = run(1, { dash: { 2: missing("getByTestId('chart')") } });
  let l = w.report(gone, { findings: [chart, f("GET /api/orders returns 404", { category: "network" })] });
  assert.deepEqual(l.findings.map((x) => [x.fingerprint, x.status]), [[oldCheck, "recurring"], [oldTitle, "recurring"]]);
  assert.equal(w.status("Chart is missing"), "wontfix", "the decision on the old id still holds");
  assert.deepEqual(triageOf(w.qaDir, [chart], gone.results)[0].priority, "p0");
  l = w.report(crawl(2, { "/": null, "/careers": "/careers: HTTP 404 (linked from /)" }), { findings: [check("Careers link is a 404", { flow: "crawl" })] });
  assert.equal(l.findings[0].fingerprint, oldCrawl);

  // Once matched, the bug answers to its new fingerprint too: a reworded title still finds it.
  l = w.report(run(3, { dash: { 2: missing("getByTestId('chart')") } }), { findings: [check("The revenue chart doesn't show")] });
  assert.deepEqual([l.findings[0].fingerprint, l.findings[0].status], [oldCheck, "recurring"]);
  // Another element in that step, and another status on that endpoint, are other bugs.
  l = w.report(run(4, { dash: { 2: missing("getByText('Export')") } }), { findings: [check("Export is missing"), f("GET /api/orders returns 500", { category: "network" })] });
  assert.deepEqual(l.findings.map((x) => x.status), ["new", "new"]);
  assert.equal(w.status("Export is missing"), "open", "the decision on the chart doesn't cover it");
  assert.equal(w.bugs().length, 5);

  // The decision alone (no bug file: the finding was never reported) matches by its old id and title.
  const other = world();
  other.decide("chart", "ignore", { fingerprint: oldCheck }, "Chart is missing");
  const ruled = (title) => ruleFindings(loadDecisions(other.qaDir), [check(title)], gone.results)[0]?.decision.id;
  assert.equal(ruled("Chart is missing"), "chart");
  assert.equal(ruled("Export is missing"), undefined);
});

test("one bug seen by the crawl and by a flow is one bug", () => {
  const w = world();
  const label = (more) => f("Book Title input on / has no accessible name", { category: "accessibility", ...more });
  w.report(crawl(1, { "/": null, "/about": null }), { findings: [label({ flow: "crawl", step: 1 })] });
  const [bug] = w.bugs();
  assert.deepEqual([bug.meta.page, bug.meta.source], ["/", "agent"]);
  const inFlow = run(2, { dash: "passed" });
  const l = w.report(inFlow, { findings: [label()] });
  assert.deepEqual([l.findings[0].fingerprint, l.findings[0].status], [bug.id, "recurring"]);
  assert.deepEqual(w.bugs().map((b) => [b.meta.flows, b.meta.page]), [[["crawl", "dash"], "/"]]);
  // A decision on it covers both, and so does the id either sighting would have had.
  w.decide("fine", "intended", { fingerprint: bug.id });
  assert.equal(ruleFindings(loadDecisions(w.qaDir), [label()], inFlow.results, loadBugs(w.qaDir))[0].decision.id, "fine");
  w.decide("fine", "intended", { fingerprint: fingerprint(label(), inFlow.results) });
  assert.equal(ruleFindings(loadDecisions(w.qaDir), [label()], inFlow.results, loadBugs(w.qaDir))[0].fingerprint, bug.id);
  // Two flows with the same title stay two bugs.
  const two = world();
  two.report(run(1, { dash: "passed", cart: "passed" }), { findings: [f("Logo is blurry"), f("Logo is blurry", { flow: "cart" })] });
  assert.equal(two.bugs().length, 2);
});

test("the same title in the same flow is the same bug, whatever else moved", () => {
  const seen = (first, then, runs = [run(1, { dash: "passed", cart: "passed" }), run(2, { dash: "passed", cart: "passed" })]) => {
    const w = world();
    w.report(runs[0], { findings: [first] });
    const l = w.report(runs[1], { findings: [then] });
    assert.deepEqual([w.bugs().length, l.findings[0].status, l.warnings], [1, "recurring", []], JSON.stringify(then));
    return w;
  };
  // A step was added before it, so the failed check has another number.
  const w = seen(check("Chart is missing"), check("Chart is missing", { step: 3 }), [run(1, { dash: { 2: missing("locator('#chart')") } }), run(2, { dash: { 3: missing("locator('#chart')") } })]);
  w.report(run(3, { dash: "passed" }));
  assert.equal(w.status("Chart is missing"), "fixed");
  // The agent judged its category differently: the latest counts, and "isn't in judgments.json" isn't said of it.
  assert.equal(seen(f("Avatar is broken", { category: "visual" }), f("Avatar is broken", { category: "content" })).bugs()[0].meta.category, "content");
  seen(f("Logo is blurry", { alsoAt: [{ flow: "cart", step: 1 }] }), f("Logo is blurry", { flow: "cart", step: 1, alsoAt: [{ flow: "dash", step: 2 }] }));

  // A flow was renamed and the bug's `flows:` line follows it (knowledge --check asks for that): the bug goes on.
  const r = world();
  r.report(run(1, { login: "passed" }), { findings: [f("Button is cut off", { flow: "login" })] });
  const [bug] = r.bugs();
  r.bugFile({ ...bug.meta, flows: ["sign-in"], priority: "p1" }, bug.body);
  assert.equal(r.report(run(2, { "sign-in": "passed" }), { findings: [f("Button is cut off", { flow: "sign-in" })] }).findings[0].fingerprint, bug.id);

  // But two pages of a crawl that answer 404 are two bugs, however generic the title.
  const c = world();
  const dead = (p) => `${p}: HTTP 404 (linked from /)`;
  c.report(crawl(1, { "/": null, "/a": dead("/a") }), { findings: [check("Broken link", { flow: "crawl", step: 2 })] });
  c.report(crawl(2, { "/": null, "/a": null, "/b": dead("/b") }), { findings: [check("Broken link", { flow: "crawl", step: 3 })] });
  assert.deepEqual(c.bugs().map((b) => [b.meta.page, b.meta.status]).sort(), [["/a", "fixed"], ["/b", "open"]]);
});

test("a decision doesn't change which bug a finding is, when two have its title", () => {
  const w = world();
  w.report(crawl(1, { "/": null, "/a": null }), { findings: [f("Totals are wrong", { flow: "crawl", step: 2 })] });
  w.report(run(2, { dash: { 2: missing("getByText('Total')") } }), { findings: [check("Totals are wrong")] });
  assert.equal(w.bugs().length, 2);
  w.decide("rule", "ignore", { title: "^Totals" });
  const third = run(3, { dash: "passed" });
  const [one, two] = [1, 2].map(() => w.report(third, { findings: [f("Totals are wrong", { step: 3 })] }).findings[0].fingerprint);
  assert.equal(two, one, "the same run, reported again");
});

test("flaky follows the latest judgment, and only the agent's word closes a flaky bug", () => {
  const w = world();
  const error = { dash: { 2: missing("getByText('Saved')") } };
  const toast = (category) => check("The toast is sometimes missing", { category });
  w.report(run(1, error), { findings: [toast("flaky")] });
  w.report(run(2, { dash: "passed" }));
  const [bug] = w.bugs();
  assert.equal(bug.meta.status, "flaky", "one pass proves nothing");
  assert.deepEqual(w.report(run(3, { dash: "passed" }), { fixed: [bug.id] }).fixed.map((b) => b.fingerprint), [bug.id]);
  w.report(run(4, error), { findings: [toast("flaky")] });
  assert.equal(w.status(bug.meta.title), "flaky");
  w.report(run(5, error), { findings: [toast("product-bug")] });
  assert.equal(w.status(bug.meta.title), "open", "it fails every time now");
  w.report(run(6, { dash: "passed" }));
  assert.deepEqual([w.status(bug.meta.title), w.bugs().length], ["fixed", 1]);
});

test("findings that share a ledger entry, and a check that fails another way, are pointed out", () => {
  const w = world();
  let l = w.report(run(1, { dash: { 2: `soft assertion: ${text("$12.00")}\nsoft assertion: ${text("$12.00").replace("#amount", "#total")}` } }), {
    findings: [f("Slide 3 title is cut off"), f("Slide 7 title is cut off", { id: "F2" }), check("Wrong price", { id: "F3" }), check("Wrong total", { id: "F4" }), check("wrong price", { id: "F5" })],
  });
  assert.equal(l.warnings.length, 2, l.warnings.join("\n"));
  assert.match(l.warnings[0], /^F1 "Slide 3 title is cut off" and F2 "Slide 7 title is cut off" count as one bug in the ledger \([0-9a-f]{12}\): .*differ by more than a number/);
  assert.match(l.warnings[1], /^F3 "Wrong price" and F4 "Wrong total" count as one bug .*`assertion`/);
  l = w.report(run(2, { dash: { 2: text("$12.25") } }), { findings: [check("Wrong price")] });
  const v = world();
  v.report(run(1, { dash: { 2: text("$12.00") } }), { findings: [check("Cents are lost")] });
  assert.deepEqual(v.report(run(2, { dash: { 2: text("$12.25") } }), { findings: [check("Cents are lost")] }).warnings, [], "another number is the same failure");
  l = v.report(run(3, { dash: { 2: text("Something went wrong") } }), { findings: [check("The payment fails")] });
  assert.match(l.warnings[0], /^F1 "The payment fails" is filed as bug [0-9a-f]{12} "Cents are lost", but its check got "Something went wrong" where it got "\$12\.25" before/);
  l = v.report(run(3, { dash: { 2: text("Something went wrong") } }), { findings: [check("The payment fails", { assertion: "Something went wrong" })] });
  assert.deepEqual([l.findings[0].status, l.warnings.length], ["new", 1], "with its own assertion it's its own bug");
  assert.match(l.warnings[0], /"Cents are lost" \(dash\) isn't in judgments.json, and its check doesn't settle it: step "2\. Step 2" of dash still fails/);
});

test("the received value is kept as it was, digits too", () => {
  const w = world();
  w.report(run(1, { dash: { 2: text("$12.00") } }), { findings: [check("Cents are lost")] });
  assert.equal(w.bugs()[0].meta.received, '"$12.00"');
});

test("a bug 0.6.0 filed for a failed check stays one bug when its title is reworded, with its decision", () => {
  const old = sha12("dash|product-bug|step 2: expect(locator).tobevisible() failed");
  const seen = (n) => run(n, { dash: { 2: missing("getByTestId('edit')") } });
  const filed = () => {
    const w = world();
    w.bugFile({ id: old, title: "Pencil icon does nothing", category: "product-bug", flows: ["dash"] });
    w.decide("pencil", "ignore", { fingerprint: old });
    return w;
  };
  let w = filed();
  let l = w.report(seen(1), { findings: [check("Edit button has no effect")] });
  assert.deepEqual([l.findings[0].fingerprint, l.findings[0].status, w.bugs().length, w.bugs()[0].meta.status], [old, "recurring", 1, "wontfix"]);
  assert.match(l.warnings[0], /^F1 "Edit button has no effect" is filed as bug [0-9a-f]{12} "Pencil icon does nothing", which had the same error in the same step: if it's another bug, .*`assertion`/);
  assert.deepEqual(w.report(seen(2), { findings: [check("Pencil: no reaction")] }).warnings, [], "from now on its own fingerprint names it");
  // It was another bug after all: the finding says so, as the warning asks.
  w = filed();
  l = w.report(seen(1), { findings: [check("Edit button has no effect", { assertion: "getByTestId('edit')" })] });
  assert.deepEqual([l.findings[0].status, w.status("Pencil icon does nothing"), w.status("Edit button has no effect")], ["new", "open", "open"]);

  // The decision came first, by the old fingerprint and without a bug: the bug it closes keeps it.
  w = world();
  w.decide("pencil", "ignore", { fingerprint: old }, "Pencil icon does nothing");
  w.report(seen(1), { findings: [check("Pencil icon does nothing")] });
  w.report(seen(2), { findings: [check("Edit button has no effect")] });
  assert.deepEqual(w.bugs().map((b) => [b.meta.status, b.meta.decision]), [["wontfix", "pencil"]]);
});

test("alsoAt: a bug seen in several flows belongs to all of them", () => {
  const w = world();
  w.report(run(1, { dash: { 2: text("$12.00") }, cart: { 1: text("$12.00") } }), { findings: [check("Cents are lost", { alsoAt: [{ flow: "cart", step: 1 }] })] });
  assert.deepEqual(w.bugs()[0].meta.flows, ["cart", "dash"]);
  w.report(run(2, { dash: "passed", cart: { 1: text("$12.00") } }));
  assert.equal(w.status("Cents are lost"), "open", "one of its flows still fails");
  // Only one of them ran: that takes the agent's word.
  const partial = (n) => run(n, { dash: "passed" }, { flags: { only: ["dash"], tag: null } });
  assert.match(w.report(partial(3)).warnings[0], /"Cents are lost" \(cart, dash\) isn't in judgments.json, and its check doesn't settle it: cart didn't run\. Look again/);
  w.report(run(4, { dash: "passed", cart: "skipped" }));
  assert.equal(w.status("Cents are lost"), "open");
  // Seen again in one flow: the other one didn't run, so it may still have it.
  w.report(run(5, { dash: { 2: text("$12.00") } }, { flags: { only: ["dash"], tag: null } }), { findings: [check("Cents are lost")] });
  assert.deepEqual(w.bugs()[0].meta.steps, ["cart: 1. Step 1", "dash: 2. Step 2"]);
  const cart = run(6, { dash: "passed", cart: "passed" });
  cart.results.flows[1] = { id: "cart", status: "failed", steps: [], trace: [{ spec: 1, step: null }] };
  assert.match(w.report(cart).warnings[0], /^open bug .* stays open: cart didn't get to step "1\. Step 1"$/, "said unasked: its step in dash passes");
  // The other flow is gone: a run of all flows doesn't have it.
  w.report(run(6, { dash: "passed" }));
  assert.equal(w.status("Cents are lost"), "fixed");
  w.report(run(7, { dash: { 2: text("$12.00") }, cart: "passed" }), { findings: [check("Cents are lost")] });
  assert.deepEqual(w.bugs()[0].meta.steps, ["dash: 2. Step 2"], "fine in the other flow now");
  assert.deepEqual(w.report(partial(8)).fixed.map((b) => b.title), ["Cents are lost"]);
});

// ------------------------------------------------------------------ fixed needs evidence

test("fixed: a check proves itself, anything else needs the agent's word", () => {
  const w = world();
  const seen = run(1, { dash: { 2: missing("locator('#chart')") } }, { baseUrl: "http://localhost:3000" });
  w.report(seen, { findings: [check("Chart is missing"), f("Table is cut off", { category: "visual" })] });
  const id = (title) => w.bugs().find((b) => b.meta.title === title).id;
  const cut = id("Table is cut off");
  w.bugFile({ id: "aaaaaaaaaaaa", title: "Filed by 0.6.0", category: "ux", flows: ["dash"] }); // no source: the safe side

  // A passed flow whose own step failed (0.6.0's soft failures) proves nothing.
  const soft = run(2, { dash: { 2: missing("locator('#chart')") } });
  soft.results.flows[0].status = "passed";
  assert.equal(w.report(soft).fixed.length, 0);

  const local = { baseUrl: "http://127.0.0.1:4173" }; // another local port is the same place
  let l = w.report(run(3, { dash: "passed" }, local));
  assert.deepEqual(l.fixed.map((b) => b.title), ["Chart is missing"]);
  assert.deepEqual(l.unconfirmed.map((b) => b.title).sort(), ["Filed by 0.6.0", "Table is cut off"]);
  assert.ok(l.warnings.some((x) => x.startsWith(`open bug ${cut} "Table is cut off" (dash) isn't in judgments.json`)));
  assert.match(ledgerMarkdown(l, []), /\*\*Still open, not checked again in this run:\*\*\n- .* \(dash\) `knowledge\/bugs\/[0-9a-f]{12}\.md`/);
  assert.equal(w.bugs().find((b) => b.id === id("Chart is missing")).meta.fixedAt, "2026-12-20T10:03:00.000Z");

  // The agent's word counts only for what it looked at, in a flow that did what its spec says.
  const steps = (o) => [1, 2, 3].map((step) => ({ flow: "dash", step, verdict: "ok", ...(step === 2 ? o : {}) }));
  l = w.report(run(4, { dash: "passed" }, local), { fixed: [cut], steps: steps({ verdict: "not-viewed" }) });
  assert.deepEqual([l.fixed.length, l.warnings.find((x) => x.includes(cut))], [0, `fixed: ${cut} "Table is cut off" stays open: not every screenshot of step "2. Step 2" of dash was looked at`]);
  l = w.report(run(5, { dash: "passed" }, local), { fixed: [cut], steps: steps({ matches_spec: "no" }) });
  assert.match(l.warnings.join("\n"), /stays open: dash didn't do what its spec says/);
  l = w.report(run(6, { dash: "skipped", cart: "passed" }, local), { fixed: [cut, "bbbbbbbbbbbb"] });
  assert.match(l.warnings.join("\n"), /stays open: dash didn't run/);
  assert.match(l.warnings.join("\n"), /fixed: there is no bug bbbbbbbbbbbb in the ledger/);
  l = w.report(run(7, { dash: "passed" }, local), { fixed: [cut], findings: [f("Table is cut off", { category: "visual" })] });
  assert.deepEqual([l.fixed.length, l.findings[0].status], [0, "recurring"]);
  assert.match(l.warnings.join("\n"), /is also a finding of this run, so it stays open/);
  l = w.report(run(8, { dash: "passed" }, local), { fixed: [cut] });
  assert.deepEqual(l.fixed.map((b) => b.fingerprint), [cut]);
  assert.equal(w.status("Filed by 0.6.0"), "open");

  // An agent that can't view images still closes what a check proves.
  const t = world();
  t.report(run(1, { dash: { 2: missing("getByText('Saved')") } }), { findings: [check("Save shows no toast", { category: "ux" })] });
  t.report(run(2, { dash: "passed" }), { steps: steps({ verdict: "not-viewed" }) });
  assert.equal(t.status("Save shows no toast"), "fixed");
});

test("fixed: a bug's own step decides, not the rest of its flow", () => {
  const names = ["Add, then save", "Edit", "Delete", "Total"];
  const edit = { Edit: "wontfix" };
  const seen = (more) => {
    const w = world();
    w.report(shop(1, names, { bad: { ...edit, Delete: missing("#gone") } }), { findings: [check("Delete does nothing", { flow: "shop", step: 3, ...more }), f("Logo is cut off", { id: "F2", flow: "shop", step: 1, category: "visual" })] });
    return { ...w, id: (title) => w.bugs().find((b) => b.meta.title === title).id };
  };
  const did = (l, title) => (l.fixed.some((b) => b.title === title) ? "fixed" : l.warnings.find((x) => x.includes(title)) ?? "silent");

  let w = seen();
  assert.deepEqual(w.bugs().map((b) => b.meta.steps).flat().sort(), ["shop: 1. Add, then save", "shop: 3. Delete"]);
  let l = w.report(shop(2, names, { bad: edit }), { fixed: [w.id("Logo is cut off")] });
  assert.deepEqual(l.fixed.map((b) => [b.title, b.by]).sort(), [["Delete does nothing", "check"], ["Logo is cut off", "agent"]], "Edit always fails");
  // Back, with a step added before it: then the same step has another number.
  w.report(shop(3, names, { bad: { ...edit, Delete: missing("#gone") } }), { findings: [check("Delete does nothing", { flow: "shop", step: 3 })] });
  assert.equal(w.status("Delete does nothing"), "regressed");
  assert.equal(did(w.report(shop(4, ["Add, then save", "Undo", "Edit", "Delete", "Total"], { bad: { Undo: "x", ...edit } })), "Delete does nothing"), "fixed");

  // It fails again. Nobody says as what, or as another bug: then an agent that looked can close it.
  w = seen();
  const still = shop(2, names, { bad: { Delete: "other" } });
  assert.match(did(w.report(still, { fixed: [w.id("Delete does nothing")] }), "Delete does nothing"), /stays open: step "3\. Delete" of shop still fails/);
  const other = check("Delete is hidden", { flow: "shop", step: 3 });
  assert.match(did(w.report(still, { findings: [other] }), "Delete does nothing"), /doesn't settle it: step "3\. Delete" of shop still fails\. Look again/);
  assert.equal(did(w.report(still, { findings: [other], fixed: [w.id("Delete does nothing")] }), "Delete does nothing"), "fixed");

  // The flow ended before it.
  w = seen();
  l = w.report(shop(2, names, { bad: edit, stop: "Edit" }), { fixed: [w.id("Delete does nothing"), w.id("Logo is cut off")] });
  assert.deepEqual([did(l, "Delete does nothing"), did(l, "Logo is cut off")], [`fixed: ${w.id("Delete does nothing")} "Delete does nothing" stays open: shop didn't get to step "3. Delete"`, "fixed"]);
  const skipped = shop(2, names);
  skipped.results.flows[0].steps[2].status = "skipped";
  assert.match(did(w.report(skipped, { fixed: [w.id("Delete does nothing")] }), "Delete does nothing"), /stays open: step "3\. Delete" of shop was skipped/);
  // The step has another name now, or is gone: its check doesn't speak for it any more, the agent can.
  const renamed = shop(3, ["Add, then save", "Edit", "Remove", "Total"], { bad: edit });
  assert.match(did(w.report(renamed), "Delete does nothing"), /doesn't settle it: shop has no step "3\. Delete" any more\. Look again/);
  assert.equal(did(w.report(renamed, { fixed: [w.id("Delete does nothing")] }), "Delete does nothing"), "fixed");

  // What a flow did after going wrong proves nothing; what goes wrong later doesn't matter.
  w = seen();
  const steps = (no) => names.map((_, i) => ({ flow: "shop", step: i + 1, verdict: "ok", matches_spec: i + 1 === no ? "no" : "yes" }));
  assert.match(did(w.report(shop(2, names), { steps: steps(1), fixed: [w.id("Delete does nothing")] }), "Delete does nothing"), /stays open: shop didn't do what its spec says/);
  assert.match(did(w.report(shop(2, names), { steps: steps(1) }), "Delete does nothing"), /^open bug .* stays open: shop didn't do/, "also when nobody asked: its step passes");
  assert.equal(did(w.report(shop(3, names), { steps: steps(4) }), "Delete does nothing"), "fixed");
});

test("fixed: a bug whose step isn't known needs its flow to get to the end", () => {
  const w = world();
  w.bugFile({ id: "aaaaaaaaaaaa", title: "Filed by 0.6.0", category: "ux", flows: ["shop"] });
  const names = ["Add", "Edit"];
  assert.match(w.report(shop(1, names, { bad: { Add: "x" }, stop: "Add" }), { fixed: ["aaaaaaaaaaaa"] }).warnings[0], /stays open: shop didn't get to its end/);
  w.report(shop(2, names, { bad: { Add: "x" } }), { fixed: ["aaaaaaaaaaaa"] });
  assert.equal(w.status("Filed by 0.6.0"), "fixed", "a step that always fails doesn't keep it open");
  // A flow that broke off outside its steps: the check that found it is the whole flow.
  const hung = run(3, { dash: "passed" });
  Object.assign(hung.results.flows[0], { status: "error", error: "flow timed out after 60s" });
  w.report(hung, { findings: [check("The page hangs", { step: undefined })] });
  assert.equal(w.report(run(4, { dash: { 2: "x" } })).fixed.length, 0);
  const crashed = shop(5, names);
  Object.assign(crashed.results.flows[0], { id: "dash", status: "error", error: "crashed at the end" });
  assert.equal(w.report(crashed).fixed.length, 0);
  assert.deepEqual(w.report(run(6, { dash: "passed" })).fixed.map((b) => b.by), ["check"]);
});

test("fixed: a check that didn't fail its step proves nothing when the step passes again", () => {
  const w = world();
  w.report(run(1, { dash: "passed" }), { findings: [check("Search box has no label", { category: "accessibility" })] });
  const l = w.report(run(2, { dash: "passed" }));
  assert.deepEqual([l.fixed, l.unconfirmed.map((b) => b.title)], [[], ["Search box has no label"]]);
});

test("fixed: the report says why a bug it was asked to close stays open", () => {
  const w = world();
  w.report(run(1, { dash: "passed" }), { findings: [f("Totals are wrong"), f("Typo", { id: "F2" })] });
  w.report(run(5, { dash: "passed" }), { findings: [f("Totals are wrong")] });
  const id = (title) => w.bugs().find((b) => b.meta.title === title).id;
  // Run 3 was judged after run 5, which still saw it.
  for (let i = 0; i < 2; i++) assert.deepEqual(w.report(run(3, { dash: "passed" }), { fixed: [id("Totals are wrong"), id("Typo")] }).warnings, [`fixed: ${id("Totals are wrong")} "Totals are wrong" stays open: 20261220-100500-abc has seen it since`]);
  assert.deepEqual([w.status("Totals are wrong"), w.status("Typo")], ["open", "fixed"]);

  // One that was archived since is fixed already: nothing to say, and the run that fixed it still shows it.
  const typo = w.file(id("Typo"));
  mkdirSync(path.join(w.qaDir, "knowledge", "archive"));
  renameSync(typo, typo.replace("bugs", "archive"));
  const gone = path.basename(typo, ".md");
  assert.deepEqual(w.report(run(6, { dash: "passed" }), { fixed: [gone] }).warnings.filter((x) => x.includes(gone)), []);
  assert.deepEqual(w.report(run(3, { dash: "passed" }), { fixed: [gone] }).fixed.map((b) => b.fingerprint), [gone]);
  assert.ok(!existsSync(typo), "an old run doesn't bring it back");
});

test("fixed: only by a run like the one that saw the bug (--env, site)", () => {
  const w = world();
  const error = { dash: { 2: missing("locator('#chart')") } };
  w.report(run(1, error, { env: { SHOP_USER: "problem_user, 2", QA_REUSE_CART: "1" }, baseUrl: "https://staging.example.com" }), { findings: [check("Chart is missing")] });
  assert.deepEqual(w.bugs()[0].meta.env, { SHOP_USER: "problem_user, 2" }, "read back whole, without the build switch");
  const id = w.bugs()[0].id;
  const same = { env: { SHOP_USER: "problem_user, 2" }, baseUrl: "https://staging.example.com" };
  let l = w.report(run(2, { dash: "passed" }, { ...same, env: { SHOP_USER: "visual_user" } }), { fixed: [id] });
  assert.match(l.warnings[0], /stays open: it was last seen with SHOP_USER=problem_user, 2, this run had SHOP_USER=visual_user/);
  w.report(run(3, { dash: "passed" }, { ...same, env: {} }));
  l = w.report(run(4, { dash: "passed" }, { ...same, baseUrl: "http://localhost:3000" }), { fixed: [id] });
  assert.match(l.warnings[0], /last seen on https:\/\/staging.example.com, this run was on http:\/\/localhost:3000/);
  assert.equal(w.status("Chart is missing"), "open");
  w.report(run(5, { dash: "passed" }, same));
  assert.equal(w.status("Chart is missing"), "fixed");
});

test("a check that passes for another --env user or site: the report says why its bugs stay open, without being asked", () => {
  const w = world();
  const bad = { 1: missing("#logo"), 2: missing("#chart") };
  const both = [check("Logo is missing", { step: 1 }), check("Chart is missing", { id: "F2" })];
  const problem = { env: { SHOP_USER: "problem_user" } };
  w.report(run(1, { dash: bad }), { findings: both });
  w.report(run(2, { dash: bad }, problem), { findings: both });
  const id = (title) => w.bugs().find((b) => b.meta.title === title).id;
  const [logo, chart] = [`${id("Logo is missing")} "Logo is missing"`, `${id("Chart is missing")} "Chart is missing"`];
  // One line for all of them, and none about a step that fails here too.
  const [line, ...rest] = w.report(run(3, { dash: "passed" })).warnings;
  assert.deepEqual([line.replace(logo, "A").replace(chart, "B").replace("B, A", "A, B"), rest], ["open bugs A, B stay open: they were last seen with SHOP_USER=problem_user, this run had none", []]);
  assert.deepEqual(w.report(run(4, { dash: { 2: missing("#chart") } }), { findings: [] }).warnings, [`open bug ${logo} stays open: it was last seen with SHOP_USER=problem_user, this run had none`]);
  assert.equal(w.report(run(5, { dash: "passed" }, problem)).fixed.length, 2);
});

test("fixed: a bug tied to no flow needs a run of every flow", () => {
  const w = world();
  w.report(run(1, { dash: "passed", cart: "passed" }), { findings: [f("Favicon is missing on every page", { category: "content", flow: undefined, step: undefined })] });
  const fixed = [w.bugs()[0].id];
  const l = w.report(run(2, { dash: "passed" }, { flags: { only: ["dash"], tag: null } }), { fixed });
  assert.match(l.warnings[0], /only some flows ran/);
  w.report(run(3, { dash: "passed", cart: { 1: "boom" } }), { fixed });
  assert.equal(w.status("Favicon is missing on every page"), "open");
  w.report(run(4, { dash: "passed", cart: "skipped" }, { flags: { only: null, tag: null } }), { fixed });
  assert.equal(w.status("Favicon is missing on every page"), "fixed");
});

test("fixed: a crawl only closes bugs of pages it saw, or whose link is gone", () => {
  const w = world();
  const dead = (p) => `${p}: HTTP 404 (linked from /)`;
  w.report(crawl(1, { "/": null, "/careers": dead("/careers"), "/terms": dead("/terms"), "/about": null }), {
    findings: [check("Careers link is a 404", { flow: "crawl", step: 2 }), check("Terms link is a 404", { flow: "crawl", step: 3 }), f("About is empty", { flow: "crawl", step: 4, category: "content" })],
  });
  const about = w.bugs().find((b) => b.meta.title === "About is empty");
  assert.deepEqual([about.meta.page, about.meta.linkedFrom], ["/about", "/"]);
  const open = () => w.bugs().filter((b) => b.meta.status === "open").map((b) => b.meta.title).sort();

  let l = w.report(crawl(2, { "/docs": null }), { fixed: [about.id] }); // --start /docs
  assert.match(l.warnings[0], /stays open: this crawl didn't visit \/about/);
  w.report(crawl(3, { "/": null }, { skipped: [{ url: "/careers", reason: "max pages (1)", from: "/" }] }));
  assert.equal(open().length, 3, "a narrower crawl closes nothing");

  // /careers answers again, /terms is still broken, /about wasn't confirmed.
  l = w.report(crawl(4, { "/": null, "/careers": null, "/terms": dead("/terms"), "/about": null }), { findings: [check("Terms link is a 404", { flow: "crawl", step: 3 })] });
  assert.deepEqual(open(), ["About is empty", "Terms link is a 404"], "one page closes while another still fails");
  assert.deepEqual(l.unconfirmed.map((b) => b.title), ["About is empty"]);
  // The link to /terms was taken out: the page that had it was crawled, and nothing was left out.
  w.report(crawl(5, { "/": null, "/about": null }, { skipped: [{ url: "/x", reason: "depth limit (3)", from: "/about" }] }));
  assert.deepEqual(open(), ["About is empty", "Terms link is a 404"], "the crawl was cut short: it may be linked further on");
  w.report(crawl(6, { "/": null, "/about": null }, { skipped: [{ url: "/logout", reason: "excluded", from: "/" }] }), { fixed: [about.id] });
  assert.deepEqual(open(), []);
});

test("fixed: a crawl finds the page that had the link, and a link that leads somewhere again", () => {
  const dead = (p, from = "/home") => `${p}: HTTP 404 (linked from ${from})`;
  // "/" redirects to /home, so that is the page the links are on.
  const site = (n, pages, change = () => {}, more) =>
    crawl(n, pages, more, (r) => {
      Object.assign(r.crawl.pages[0], { redirectedTo: "/home" });
      for (const p of r.crawl.pages.slice(1)) p.from = "/home";
      change(r);
    });
  const seen = (more) => {
    const w = world();
    w.report(site(1, { "/": null, "/gone": dead("/gone") }), { findings: [check("Broken link /gone", { flow: "crawl", step: 2 })] });
    assert.equal(w.bugs()[0].meta.linkedFrom, "/home");
    return { ...w, last: (r, judged) => w.report(r, judged).warnings.at(-1), now: (r, judged) => (w.report(r, judged), w.bugs()[0].meta.status) };
  };
  assert.equal(seen().now(site(2, { "/": null })), "fixed", "the link was taken out");
  assert.equal(seen().now(site(2, { "/": "/: uncaught page error: x" }, (r) => (r.crawl.pages[0].status = 200))), "fixed", "a script error on that page doesn't hide its links");
  assert.equal(seen().now(site(2, { "/": "/ did not load: timeout" }, (r) => Object.assign(r.crawl.pages[0], { status: 0, error: "timeout" }))), "open", "that page didn't load");
  assert.equal(seen().now(crawl(2, { "/home": dead("/home", "nowhere") })), "fixed", "that page is gone, and its links with it");
  assert.equal(seen().now(crawl(2, { "/": null, "/home": null }, {}, (r) => (Object.assign(r.flows[0].steps[1], { status: "skipped" }), r.crawl.pages.pop()))), "fixed", "it redirects to / now");
  assert.match(seen().last(crawl(2, { "/docs": null }), { fixed: [] }) ?? "", /^$/);
  let w = seen();
  assert.match(w.last(crawl(2, { "/docs": null }), { fixed: [w.bugs()[0].id] }), /stays open: this crawl didn't visit \/gone or \/home, which linked to it/);
  // Cut short: another page may still have the link, so its check doesn't settle it. The agent can.
  const short = site(2, { "/": null }, undefined, { skipped: [{ url: "/x", reason: "max pages (1)", from: "/home" }] });
  assert.match(w.last(short), /doesn't settle it: nothing linked to \/gone, but the crawl was cut short\. Look again/);
  assert.equal(w.now(short, { fixed: [w.bugs()[0].id] }), "fixed");

  // The page itself is reached through a redirect now.
  w = world();
  w.report(crawl(1, { "/": null, "/home": null }), { findings: [f("Home is empty", { flow: "crawl", step: 2, category: "content" })] });
  assert.deepEqual(w.report(site(2, { "/": null }), { fixed: [w.bugs()[0].id] }).fixed.map((b) => b.title), ["Home is empty"]);

  // The link redirects to a page the crawl knows, or leads to a file: a skipped step, and it works.
  const skip = (reason) => site(2, { "/": null, "/gone": null }, (r) => {
    Object.assign(r.flows[0].steps[1], { status: "skipped", error: reason, screenshot: undefined });
    r.crawl.pages.pop();
    r.crawl.skipped.push({ url: "/gone", from: "/home", reason });
  });
  assert.equal(seen().now(skip("redirects to /home (already visited)")), "fixed");
  assert.equal(seen().now(skip("not HTML (text/plain)")), "fixed");
  // A file the crawl only asked for has no step: it's there again, or leads to a page.
  const file = (more) => site(2, { "/": null }, (r) => more(r.crawl));
  assert.equal(seen().now(file((c) => (c.files = [{ url: "/gone", from: "/home" }]))), "fixed");
  assert.equal(seen().now(file((c) => c.skipped.push({ url: "/gone", from: "/home", reason: "redirects to /home" }))), "fixed");
  assert.notEqual(seen().now(file((c) => (c.skipped.push({ url: "/gone", from: "/home", reason: "redirects to /home" }), (c.pages.find((p) => p.redirectedTo === "/home").notFound = true)))), "fixed");
  assert.notEqual(seen().now(file((c) => c.skipped.push({ url: "/gone", from: "/home", reason: "not HTML (file extension), not checked: HEAD answers 405" }))), "fixed");
  // It answers 200 now, with the page of an address that doesn't exist.
  w = seen();
  assert.match(w.last(site(2, { "/": null, "/gone": null }, (r) => (r.crawl.pages[1].notFound = true))), /doesn't settle it: \/gone looks like the app's "not found" page/);
});

test("fixed: a bug that the crawl and a flow saw closes only by the check that found it", () => {
  const save = { "2": "Save does nothing" };
  const seen = (what, more) => ({ findings: [what("Save does nothing", more)] });
  const page = { flow: "crawl", step: 2 };
  // A flow's check found it, the agent filed it for the crawled page too, and the check failed again.
  let w = world();
  w.report(run(1, { dash: save }), seen(check));
  w.report(crawl(2, { "/": null, "/dash": null }), seen(f, page));
  w.report(run(3, { dash: save }), seen(check));
  assert.deepEqual([w.bugs().length, w.bugs()[0].meta.source, w.bugs()[0].meta.flows], [1, "check", ["crawl", "dash"]]);
  let l = w.report(crawl(4, { "/": null, "/dash": null }));
  assert.deepEqual([w.status("Save does nothing"), l.fixed.length], ["open", 0], "the flow didn't run");
  assert.match(l.warnings[0], /its check doesn't settle it: dash didn't run\. Look again/);
  w.report(run(5, { dash: "passed" }));
  assert.equal(w.status("Save does nothing"), "fixed");

  // The other way round: the crawl's own check found it, and the agent saw it in a flow that passes.
  const dead = { "/": null, "/dash": "/dash: HTTP 500 (linked from /)" };
  w = world();
  w.report(crawl(1, dead), seen(check, page));
  w.report(run(2, { dash: "passed" }), seen(f));
  w.report(crawl(3, dead), seen(check, page));
  l = w.report(run(4, { dash: "passed" }));
  assert.deepEqual([w.bugs().length, w.status("Save does nothing"), l.fixed.length], [1, "open", 0]);
  assert.match(l.warnings[0], /its check doesn't settle it: the crawl didn't run\. Look again/);
});

test("fixed: a crawl bug filed without its page stays open until it has one", () => {
  const w = world();
  const bug = { id: "aaaaaaaaaaaa", title: "Terms link leads to a 404 page", category: "product-bug", flows: ["crawl"] };
  w.bugFile(bug);
  const l = w.report(crawl(1, { "/": null, "/a": null }), { fixed: [bug.id] });
  assert.deepEqual([w.status(bug.title), l.warnings], ["open", [`fixed: ${bug.id} "${bug.title}" stays open: it was filed without its page: add \`page: /<path>\` to knowledge/bugs/${bug.id}.md, then a crawl that visits it can tell`]]);
  assert.match(w.report(crawl(2, { "/": null })).warnings[0], /^open bug aaaaaaaaaaaa .* stays open: it was filed without its page/, "also when nobody asked");
  w.bugFile({ ...bug, page: "/terms" });
  w.report(crawl(3, { "/": null, "/a": null }), { fixed: [bug.id] });
  assert.equal(w.status(bug.title), "open");
  w.report(crawl(4, { "/": null, "/terms": null }), { fixed: [bug.id] });
  assert.equal(w.status(bug.title), "fixed");
});

test("review.md names the open bugs to look for, under the flow they were seen in", () => {
  const w = world();
  writeFileSync(path.join(w.qaDir, "qa.config.json"), "{}");
  w.bugFile({ id: "aaaaaaaaaaa1", title: "Table is cut off", severity: "minor", userSeverity: "major", source: "agent", flows: ["dash"] });
  w.bugFile({ id: "aaaaaaaaaaa2", title: "Chart is missing", source: "check", priority: "p0", flows: ["dash", "crawl"] });
  w.bugFile({ id: "aaaaaaaaaaa6", title: "Sorting does nothing", severity: "info", source: "check", flows: ["dash"], env: { SHOP_USER: "problem_user" } });
  w.bugFile({ id: "aaaaaaaaaaa3", title: "Old one", status: "fixed", flows: ["dash"] });
  w.bugFile({ id: "aaaaaaaaaaa5", title: "Pencil does nothing", status: "wontfix", flows: ["dash"] });
  w.bugFile({ id: "aaaaaaaaaaa4", title: "Favicon is missing", severity: "minor", flows: [] });
  const runDir = path.join(w.qaDir, "reports", "runs", "20261220-100100-abc");
  mkdirSync(runDir, { recursive: true });
  const flow = (id, status) => ({ id, title: id, tags: [], status, ms: 1, events: [], artifacts: [], specSteps: [], scriptState: "ok" });
  buildRunOutputs({ runDir, run: { id: "r", startedAt: "2026-12-20T10:01:00.000Z", durationMs: 1, repo: "demo", tool: "t", env: {} }, flows: [flow("dash", "passed"), flow("cart", "passed")], notRun: [] });
  const md = readFileSync(path.join(runDir, "review.md"), "utf8");
  assert.match(md, /Open bugs tied to no flow\. [^\n]*\n- `aaaaaaaaaaa4` minor: Favicon is missing\n\n## dash/);
  assert.match(md, /## dash: [^\n]*(?:\n[^\n]*)*?\nOpen bugs seen in this flow\. [^\n]*add its id to `fixed`\.\n- `aaaaaaaaaaa2` major: Chart is missing \(found by a check\)\n- `aaaaaaaaaaa1` major: Table is cut off\n- `aaaaaaaaaaa6` info: Sorting does nothing \(this run can't close it: last seen with SHOP_USER=problem_user, this run had none\)\n- `aaaaaaaaaaa5` major: Pencil does nothing \(wontfix: a decision covers it under this title\)\n\n## cart/);
  assert.doesNotMatch(md, /Old one/);
});

// ------------------------------------------------------------------ re-judging, and other machines

test("re-judging a run: a regressed bug taken out and put back is regressed again", () => {
  const w = world();
  const bug = f("Totals are wrong");
  w.report(run(1, { dash: "passed" }), { findings: [bug] });
  w.report(run(2, { dash: "passed" }), { fixed: [w.bugs()[0].id] });
  for (const [findings, status] of [[[bug], "regressed"], [[], "fixed"], [[bug], "regressed"]]) {
    w.report(run(3, { dash: "passed" }), { findings });
    assert.equal(w.status("Totals are wrong"), status);
  }
  assert.equal(w.bugs()[0].meta.seenCount, 2);
});

test("reporting a run again that 0.6.0 reported doesn't reopen what it called fixed", () => {
  const w = world();
  w.report(run(1, { dash: "passed" }), { findings: [f("Totals are wrong")] });
  w.report(run(2, { dash: "passed" }), { fixed: [w.bugs()[0].id] });
  const file = path.join(w.qaDir, "reports", "runs", "20261220-100200-abc", "ledger.json");
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(ledger.fixed[0].by, "agent");
  delete ledger.fixed[0].by;
  writeFileSync(file, JSON.stringify(ledger));
  for (let i = 0; i < 2; i++) assert.deepEqual(w.report(run(2, { dash: "passed" })).unconfirmed, []);
  assert.equal(w.status("Totals are wrong"), "fixed");
});

test("re-judging a run keeps a ruling made since", () => {
  const w = world();
  w.report(run(1, { dash: { 2: missing("locator('#x')") } }), { findings: [check("X is missing")] });
  const [bug] = w.bugs();
  w.report(run(2, { dash: "passed" }));
  w.bugFile({ ...bug.meta, status: "wontfix", decision: "x" }); // qagaze decide
  w.report(run(2, { dash: "passed" }));
  assert.deepEqual([w.bugs()[0].meta.status, w.bugs()[0].meta.decision], ["wontfix", "x"]);

  // And one that was taken back since stays taken back.
  w.decide("rule", "ignore", { title: "^X" });
  const seen = run(3, { dash: { 2: missing("locator('#x')") } });
  w.report(seen, { findings: [check("X is missing")] });
  const later = run(4, { dash: { 2: missing("locator('#x')"), 3: "boom" } });
  w.report(later, { findings: [check("X is missing")] });
  w.decide("rule", "ignore", { title: "^never$" });
  const [now] = w.bugs();
  applyDecision(now.meta, null); // qagaze decisions --remove
  w.bugFile(now.meta, now.body);
  w.report(later);
  assert.deepEqual([w.bugs()[0].meta.status, w.bugs()[0].meta.decision], ["open", undefined]);
});

test("re-judging a run doesn't undo what an older run, judged after it, found", () => {
  const w = world();
  w.report(run(5, { dash: "passed" }), { findings: [f("Totals are wrong", { severity: "minor" })] });
  w.report(run(2, { dash: "passed" }), { findings: [f("Totals are wrong", { severity: "blocker" })] });
  w.report(run(5, { dash: "passed" }));
  const [bug] = w.bugs();
  assert.deepEqual([bug?.meta.status, bug.meta.seenCount, bug.meta.severity, bug.meta.lastSeen.run], ["open", 2, "minor", "20261220-100500-abc"], "run 2 saw it too; the newest run's judgment counts");
});

test("a decision gives the status back that it took; a fixed bug stays fixed", () => {
  const w = world();
  const [open, back, flaky] = [f("Totals are wrong"), f("Logo is gone", { id: "F2" }), f("Chart flickers", { id: "F3", category: "flaky" })];
  w.report(run(1, { dash: "passed" }), { findings: [open, back, flaky] });
  const id = (title) => w.bugs().find((b) => b.meta.title === title).id;
  w.report(run(2, { dash: "passed" }), { findings: [open, flaky], fixed: [id("Logo is gone")] });
  const all = () => [open, back, flaky].map((x) => w.status(x.title));
  assert.deepEqual(all(), ["open", "fixed", "flaky"]);
  w.decide("rule", "ignore", { title: "." });
  w.report(run(1, { dash: "passed" }), { findings: [open, back, flaky] });
  assert.deepEqual(all(), ["open", "fixed", "flaky"], "a run others came after changes nothing");
  w.report(run(3, { dash: "passed" }), { findings: [open, back, flaky] });
  assert.deepEqual(all(), ["wontfix", "wontfix", "wontfix"]);

  // The rule goes, and with it what it did, however the next report is made.
  w.decide("rule", "ignore", { title: "^never$" });
  w.report(run(4, { dash: "passed" }), { findings: [open, back, flaky] });
  assert.deepEqual(all(), ["open", "regressed", "flaky"]);
  assert.ok(w.bugs().every((b) => !("decision" in b.meta || "statusBefore" in b.meta)));
});

test("runs from machines in other time zones are ordered by their real time", () => {
  const w = world();
  const at = (id, startedAt) => run(1, { dash: "passed" }, { id, startedAt });
  const bug = f("Totals are wrong");
  w.report(at("20261220-130000-abc", "2026-12-20T07:15:00.000Z"), { findings: [bug] });
  w.report(at("20261220-140000-abc", "2026-12-20T08:15:00.000Z"), { fixed: [w.bugs()[0].id] });
  const l = w.report(at("20261220-100000-abc", "2026-12-20T10:00:00.000Z"), { findings: [bug] }); // UTC, 1h45 later
  assert.equal(l.findings[0].status, "regressed");
  assert.equal(w.status("Totals are wrong"), "regressed");
});

// ------------------------------------------------------------------ what people write in a bug file

test("a new bug's file starts with the finding's repro and cause; what people write is kept", () => {
  const w = world();
  const bug = f("Totals are wrong", { repro: ["1. Open the cart", "Add two items"], cause: "sum() skips the last row", evidence: ["a.jpg"] });
  w.report(run(1, { dash: "passed" }), { findings: [bug] });
  const file = w.file(w.bugs()[0].id);
  assert.match(readFileSync(file, "utf8"), /## Repro\n1\. Open the cart\n2\. Add two items\n\n## Root cause\nsum\(\) skips the last row\n\n## Evidence\n<!--[^\n]*isn't committed\) -->\n- `reports\/runs\/20261220-100100-abc\/a\.jpg`\n$/);
  // Re-judged: QAGaze's own text follows the finding, and a finding that's dropped takes its file with it.
  w.report(run(1, { dash: "passed" }), { findings: [{ ...bug, cause: "tax is added twice" }] });
  assert.match(readFileSync(file, "utf8"), /tax is added twice/);
  w.report(run(1, { dash: "passed" }));
  assert.ok(!existsSync(file));

  w.report(run(1, { dash: "passed" }), { findings: [bug] });
  writeFileSync(file, `${readFileSync(file, "utf8")}- \n# Discussion\nAna: only with > 12 rows.\n\n### Workaround\nZoom out.\n`);
  w.report(run(1, { dash: "passed" }));
  assert.ok(existsSync(file), "a file someone wrote in stays");
  w.report(run(2, { dash: "passed" }), { findings: [bug] });
  w.report(run(3, { dash: "passed" }), { findings: [bug] });
  const body = readFileSync(file, "utf8");
  assert.match(body, /- `reports\/runs\/20261220-100300-abc\/a\.jpg`\n- \n# Discussion\nAna: only with > 12 rows\.\n\n### Workaround\nZoom out\.\n$/);
  assert.equal(body.match(/reports\/runs/g).length, 1);
});

test("front matter: a double-quoted regex with a backslash, written by hand", () => {
  assert.equal(parseBug('---\nmatch:\n  title: "^Order \\d+ total"\n---\n').meta.match.title, "^Order \\d+ total");
  assert.deepEqual(parseBug(formatBug({ steps: ["cart", "shop: 1. Add, then save"] }, "")).meta.steps, ["cart", "shop: 1. Add, then save"]);
  assert.equal(parseBug('---\ntitle: "Save" and "Close" overlap\n---\n').meta.title, '"Save" and "Close" overlap');
});
