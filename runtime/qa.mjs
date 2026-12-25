// qagaze Playwright runtime. Copied into <repo>/qagaze/lib/qa.mjs by `qagaze init`; refresh
// with `qagaze update`. Runs under the qagaze harness (src/harness.mjs), which launches
// Chromium and hands this file { browser, expect } on globalThis.__qaHost. It imports nothing from
// Playwright on purpose: the repo it lives in has no node_modules.
//
//   import { flow, step, expect, fixture, upload, download, artifact, env } from "../lib/qa.mjs";
//   export default flow("login", async ({ page }) => {
//     await step("open login", async () => { await page.goto(env.url("/login")); },
//       { expect: "Email + password form, no error banner" });
//   }, { timeout: "5m" });
//
// Each step: runs, then takes a masked screenshot (viewport JPEG, written at once as
// screens/<flow>/NN-<step>.jpg or NN-<step>-FAILED.jpg) and records URL, title, visible text,
// console errors, failed requests, dialogs, web vitals (LCP, CLS) and timing. Everything is printed as `QA_EVENT {json}` lines on
// stdout (step-start when a step begins, step when it ends), which the qagaze runner shows live
// and turns into results.json. The runner, not this file, decides pass/fail.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const VERSION = "1.1.0";

const H = globalThis.__qaHost;
if (!H || !H.browser || !H.expect) {
  throw new Error("qa.mjs runs under the QAGaze harness: use `qagaze run`, not `node <script>`");
}
const E = H.env ?? process.env;
const RUN_DIR = H.runDir ?? E.QA_RUN_DIR ?? ".";
const FLOW_ID = H.flowId ?? E.QA_FLOW_ID ?? "flow";
const SCRIPT_DIR = H.scriptPath ? path.dirname(H.scriptPath) : process.cwd();
const FAIL_FAST = E.QA_FAIL_FAST === "1"; // run --fail-fast: a failed soft step ends the flow too
const TEXT_LIMIT = Number(E.QA_TEXT_LIMIT || 2000);
const EXPECT_TIMEOUT = Number(E.QA_EXPECT_TIMEOUT || 10000);
// Tracing: "on-failure" (default) keeps traces/<flow>.zip for a failed flow; "off" never starts it.
const TRACE = E.QA_TRACE === "off" ? "off" : "on-failure";
// Accessibility: axe-core (source handed over by the harness) runs after each step's screenshot.
// QA_A11Y "off" skips it; the warn/fail decision is the runner's (the gate), not this file's.
const IMPACTS = ["minor", "moderate", "serious", "critical"];
const A11Y_ON = E.QA_A11Y !== "off" && H.axeSource !== undefined; // null: the harness couldn't load axe-core
const A11Y_MIN = Math.max(0, IMPACTS.indexOf(E.QA_A11Y_IMPACT || "serious"));
const A11Y_TIMEOUT = Number(E.QA_A11Y_TIMEOUT || 15000);
const A11Y_MAX_TARGETS = 5;
const SCREENS_TIMEOUT = Number(E.QA_SCREENS_TIMEOUT || 20_000); // for the pictures of a tall page, a screen at a time
const MAX_ITEMS = 30; // console messages, requests and dialogs kept per step (the counts are always whole)
const IGNORE = safe(() => JSON.parse(E.QA_IGNORE_REQUESTS || "[]")) ?? []; // qa.config.json ignoreRequests
const READ_ONLY = E.QA_MODE === "read-only"; // record the requests that may change data
const SECRET_WORDS = ["key", "token", "secret", "password", "passwd", "credential"];
const SECRET_ATTRS = ["name", "id", "placeholder", "aria-label", "autocomplete"];
const TYPED = ":not(button, [type=checkbox], [type=radio], [type=submit], [type=button], [type=reset], [type=image])"; // "Show password" holds no secret
const MASK_SELECTOR = [
  "input[type=password]",
  "[data-qa-mask]",
  `[data-qa-mask-auto]${TYPED}`, // controls of labels that mention a secret, tagged just before each capture
  ...SECRET_ATTRS.flatMap((a) => SECRET_WORDS.map((w) => `input${TYPED}[${a}*="${w}" i]${w === "key" ? `:not([${a}*="keyword" i])` : ""}`)),
  ...(E.QA_MASK_SELECTORS ? E.QA_MASK_SELECTORS.split("||").filter(Boolean) : []),
].join(", ");

// ---------------------------------------------------------------- env

/** Environment helpers. Values come from qagaze/.env.qa (loaded by the runner) and the shell. */
export const env = {
  baseUrl: (E.QA_BASE_URL || "http://localhost:3000").replace(/\/$/, ""),
  /** Absolute URL for a path on the app under test. */
  url(p = "/") {
    return /^https?:/.test(p) ? p : `${env.baseUrl}${p.startsWith("/") ? "" : "/"}${p}`;
  },
  /** Value of an env var, or `fallback`. */
  get(name, fallback = undefined) {
    return E[name] !== undefined && E[name] !== "" ? E[name] : fallback;
  },
  /** Value of an env var; skips the flow when missing. */
  require(name) {
    const v = E[name];
    if (v === undefined || v === "") throw new QaSkip(`no value for ${name} (qagaze/.env.qa, the shell or --env)`);
    return v;
  },
  has(...names) {
    return names.every((n) => E[n] !== undefined && E[n] !== "");
  },
};

// ---------------------------------------------------------------- events

function emit(type, data) {
  H.emit(type, data);
}

/** Thrown to skip the rest of a flow with a reason (missing key, feature off). Not a failure. */
export class QaSkip extends Error {
  constructor(reason) {
    super(reason);
    this.name = "QaSkip";
  }
}
/** Skip the rest of this flow: `skip("needs STRIPE_SECRET_KEY")`. */
export function skip(reason) {
  throw new QaSkip(reason);
}

class QaStepFailed extends Error {
  constructor(msg) {
    super(msg);
    this.name = "QaStepFailed";
  }
}
class QaTimeout extends Error {
  constructor(msg) {
    super(msg);
    this.name = "QaTimeout";
  }
}

// ---------------------------------------------------------------- flow + step

let current = null; // the running flow's state: see flow()

/**
 * Wrap a flow body. `fn` receives { page, context, browser, env, api }. One browser context per flow,
 * with `baseURL` set. Open pages with `env.url("/login")`: a plain `page.goto("/login")` drops the path of a base URL
 * that has one (https://host/app). Options:
 *   viewport  { width, height } (default: qa.config.json browser.viewport)
 *   timeout   "5m" | "90s" | ms (default: the flow's `timeout:` front matter / qa.config.json flowTimeout)
 * Use as `export default flow("Title", async ({ page }) => { ... }, { timeout: "5m" })`.
 */
export function flow(title, fn, { viewport, timeout } = {}) {
  return async function runFlow() {
    const vp = viewport || { width: Number(E.QA_VIEWPORT_WIDTH || 1366), height: Number(E.QA_VIEWPORT_HEIGHT || 900) };
    const timeoutMs = toMs(timeout) ?? H.flowTimeoutMs ?? toMs(E.QA_FLOW_TIMEOUT) ?? 10 * 60_000;
    const context = await H.browser.newContext({ viewport: vp, ignoreHTTPSErrors: true, acceptDownloads: true, baseURL: env.baseUrl });
    if (TRACE !== "off") await context.tracing.start({ title, screenshots: true, snapshots: true }).catch(() => {});
    // Web vitals for the page budgets: buffered observers in every document, read after each step.
    await context.addInitScript(VITALS_INIT).catch(() => {});
    await context.addInitScript(SHADOW_INIT).catch(() => {});
    const page = await context.newPage();
    const state = {
      page,
      context,
      stepIndex: 0,
      // What the page did since the last step's evidence, so nothing between two steps gets lost.
      // `reading`: console messages still being completed.
      console: [],
      reading: [],
      failed: [],
      writes: [],
      dialogs: [],
      failedUrls: new Set(), // of the whole flow: Chrome's console line about one may come a step later
      soft: null,
      anyFailed: false,
      frozen: false, // the page stopped answering (see ask())
      done: false,
      hidden: new Map(), // what masked elements say, and what to put in its place in an error text
      names: new Set(), // screenshot and artifact names used
      a11ySeen: new Set(), // page + rule id + target already reported in this flow, so a later step doesn't repeat it
    };
    current = state;
    watch(state, page);

    const started = Date.now();
    emit("flow-start", { title, baseUrl: env.baseUrl, viewport: vp, runtime: VERSION, timeoutMs });
    let status = "passed";
    let error;
    let timer;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new QaTimeout(`flow timed out after ${fmtMs(timeoutMs)}`)), timeoutMs);
    });
    const body = (async () => fn({ page, context, browser: H.browser, env, api }))();
    try {
      await Promise.race([body, timedOut]);
    } catch (e) {
      if (e instanceof QaSkip || e?.name === "QaSkip") {
        status = "skipped";
        error = e.message;
      } else if (e?.name === "QaStepFailed") {
        status = "failed";
        error = e.message;
      } else {
        status = "failed";
        error = e?.name === "QaTimeout" ? e.message : errText(e, state.hidden);
        await settle(state);
        if (!state.frozen) await shot(state, "flow-error", { full: true, png: true }).catch(() => {});
      }
    } finally {
      clearTimeout(timer);
      state.done = true; // a step still running after a timeout must not emit after flow-end
      current = null;
      let trace;
      if (TRACE === "off") {
        // never started: nothing to stop or keep
      } else if (status === "failed" || state.anyFailed) {
        trace = `traces/${FLOW_ID}.zip`;
        await context.tracing.stop({ path: path.join(RUN_DIR, trace) }).catch(() => (trace = undefined));
      } else {
        await context.tracing.stop().catch(() => {});
      }
      emit("flow-end", { title, status, error, ms: Date.now() - started, ...(trace ? { trace } : {}) });
      await state.page.close().catch(() => {});
      await context.close().catch(() => {});
      // After a timeout a script's `finally` still has work: it cleans up.
      await Promise.race([body.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    }
  };
}

/** Record what a page logs, requests and asks, for the step running at that moment. */
function watch(state, page) {
  page.on("console", (m) => {
    const type = m.type();
    if (type !== "error" && type !== "warning" && type !== "assert") return;
    const entry = { type, text: String(m.text()).slice(0, 500), url: safe(() => m.location().url)?.slice(0, 300) || undefined };
    if (RESOURCE_ERROR.test(entry.text) && ignored(entry.url)) return;
    state.console.push(entry);
    if (type === "error" && state.console.length <= MAX_ITEMS) state.reading.push(addMessages(m, entry));
  });
  page.on("pageerror", (e) => state.console.push({ type: "error", text: `[pageerror] ${String(e?.message ?? e).slice(0, 480)}` }));
  page.on("request", (r) => noteWrite(state, r.method(), r.url()));
  page.on("response", (r) => {
    const s = r.status();
    if (s >= 400 && !ignored(r.url())) state.failed.push({ status: s, method: safe(() => r.request().method()), url: r.url().slice(0, 300) });
  });
  page.on("requestfailed", (r) => {
    const error = safe(() => r.failure()?.errorText);
    // Aborted: a download, or a request that the page or a navigation cancelled. Nothing went wrong.
    if (error !== "net::ERR_ABORTED" && !ignored(r.url())) state.failed.push({ status: 0, method: safe(() => r.method()), url: r.url().slice(0, 300), error });
  });
  page.on("dialog", (d) => {
    const type = d.type();
    // A listener of the script's own answers the dialog; without one, do what Playwright does.
    const own = page.listenerCount("dialog") > 1 || state.context.listenerCount("dialog") > 0;
    const accept = type === "beforeunload";
    state.dialogs.push({ type, message: d.message().slice(0, 500), action: own ? "left to the script" : accept ? "accepted" : "dismissed" });
    if (!own) (accept ? d.accept() : d.dismiss()).catch(() => {});
  });
}

/**
 * For the crawl: go on in a fresh page of the same context, because a script blocks the current one.
 * Returns the new page. The step that calls it gets `frozen` and no evidence: the new page is blank.
 */
export async function replacePage() {
  const s = current;
  if (!s) throw new Error("replacePage() called outside flow()");
  const old = s.page;
  s.page = await s.context.newPage();
  watch(s, s.page);
  old.close().catch(() => {});
  return s.page;
}

/**
 * One user-visible action. Options:
 *   expect      what the screen should show afterwards, in plain words. The agent judges the
 *               screenshot against it; scripted assertions inside `fn` are what pass/fail the step.
 *   screenshot  true (default: the viewport) | false | "full" (the whole page; a tall one also a screen
 *               at a time, so it stays readable) | "screens" (the viewport, then the rest of the page a
 *               screen at a time, scrolling down to it: what `qagaze crawl` uses). When the window has
 *               nothing to scroll, both go through the largest element that scrolls.
 *   soft        true: a failure is recorded but the flow continues (not with run --fail-fast)
 *   skip        a reason: the step is recorded as skipped and `fn` doesn't run; the flow goes on.
 *               For a build-only reuse switch: `QA_REUSE_<THING>=<id>` (`qagaze run --only <id>
 *               --env QA_REUSE_DECK=<id>`) skips the steps that create the costly item, e.g.
 *               `{ skip: REUSE && "reusing deck " + REUSE }`, and a `setup:` step opens it instead.
 *               (`skip()` inside a step skips the whole flow: that's for a missing key or feature.)
 *   a11y        false: no accessibility check after this step (qa.config.json checks.a11y turns it
 *               off for every step). Otherwise axe-core runs on the page once the screenshot is taken
 *               and the step records the violations at or above checks.a11yImpact that no earlier
 *               step of this flow reported (same rule on the same element of the same page).
 *   expectStatus  an HTTP status, or a list, that this step causes on purpose, e.g. [401] for a wrong
 *               password. Those answers are listed as expected, and don't count as failed requests or
 *               console errors.
 *   fresh       true, for the crawl: errors and failed requests from before this step belong to no step.
 *               Otherwise those that arrive between two steps count in the next one.
 * A failed `expect.soft(...)` inside `fn` fails the step but lets the flow continue, like `soft`.
 */
export async function step(name, fn, opts = {}) {
  const s = current;
  if (!s) throw new Error("step() called outside flow()");
  const index = ++s.stepIndex;
  const page = s.page;
  if (opts.fresh) for (const list of [s.console, s.reading, s.failed]) list.length = 0;
  s.frozen = false;
  emit("step-start", { index, name, expect: opts.expect });
  if (opts.skip) {
    emit("step", { index, name, status: "skipped", error: String(opts.skip), ms: 0, expect: opts.expect });
    return;
  }
  if (TRACE !== "off") await safeAsync(() => s.context.tracing.group(`${index}. ${name}`));
  const started = Date.now();
  let status = "passed";
  let thrown;
  s.soft = [];
  try {
    await fn(s.page);
  } catch (e) {
    if (e instanceof QaSkip || e?.name === "QaSkip") {
      s.soft = null;
      if (TRACE !== "off") await safeAsync(() => s.context.tracing.groupEnd());
      if (!s.done) emit("step", { index, name, status: "skipped", error: e.message, ms: Date.now() - started, expect: opts.expect });
      throw e;
    }
    status = "failed";
    thrown = e;
  }
  const softErrors = s.soft ?? [];
  s.soft = null;
  const softOnly = status === "passed" && softErrors.length > 0;
  if (softErrors.length) status = "failed";
  const ms = Date.now() - started;
  if (TRACE !== "off") await safeAsync(() => s.context.tracing.groupEnd());
  if (s.done) throw new QaTimeout("flow already ended");
  // Let late console errors / responses arrive before collecting.
  await sleepMs(150);
  let screenshot;
  let info;
  let vitals;
  let a11y;
  // `fn` swapped a blocked page for a new one (the crawl): the new one is blank, so there is nothing to look at.
  const replaced = s.page !== page;
  if (replaced) info = { url: safe(() => page.url()) };
  else {
    await settle(s);
    if (opts.screenshot !== false && !s.frozen) {
      screenshot = await shot(s, `${pad(index)}-${slug(name)}${status === "failed" ? "-FAILED" : ""}`, { full: opts.screenshot === "full" }).catch(
        (e) => (console.error(`screenshot failed: ${errText(e)}`), undefined),
      );
    }
    info = await pageInfo(s);
    // Chrome's own empty page and error page say nothing about the app's speed or accessibility.
    const inApp = !/^(about|chrome-error):/.test(info.url);
    if (inApp) vitals = await readVitals(s);
    if (s.done) throw new QaTimeout("flow already ended");
    // After the screenshot, so axe's work never shows in it. Absent when off or opted out.
    if (inApp && A11Y_ON && opts.a11y !== false && !s.frozen) a11y = await a11yCheck(s);
  }
  if (s.reading.length) await Promise.race([Promise.all(s.reading.splice(0)), sleepMs(500)]);
  if (s.done) throw new QaTimeout("flow already ended");
  // Last: scrolling a page can load more of it, which must not change the vitals above.
  let screens;
  if (screenshot && !s.frozen && !replaced && /^(full|screens)$/.test(opts.screenshot))
    screens = await screenByScreen(s, index, `${pad(index)}-${slug(name)}`, opts.screenshot === "full");
  if (s.done) throw new QaTimeout("flow already ended");
  if (s.frozen) status = "failed";
  // Now that the page said which of its text is masked: the received value may be that text.
  const errors = [thrown && errText(thrown, s.hidden), ...softErrors.map((e) => `soft assertion: ${errText(e, s.hidden)}`), s.frozen && FROZEN];
  const error = errors.filter(Boolean).join("\n") || undefined;
  if (status === "failed") s.anyFailed = true;
  emit("step", {
    index,
    name,
    status,
    error,
    ms,
    expect: opts.expect,
    screenshot,
    ...(screens ? { screens } : {}),
    ...info,
    ...pageLog(s, opts.expectStatus),
    ...(s.frozen || replaced ? { frozen: true } : {}),
    ...(vitals ? { vitals } : {}),
    ...(a11y ? (a11y.error ? { a11y: [], a11yError: a11y.error } : { a11y: a11y.violations }) : {}),
  });
  // Nothing more can be done in a frozen page, so even a soft step ends the flow.
  if (status === "failed" && (s.frozen || FAIL_FAST || !(opts.soft || softOnly))) throw new QaStepFailed(`step ${index} "${name}": ${error}`);
}

/**
 * What the page logged and requested since the last step's evidence, as the step event has it: each list
 * at most MAX_ITEMS long (errors before warnings), `totals` with the whole counts.
 */
function pageLog(s, expectStatus) {
  const expected = [expectStatus ?? []].flat().map(Number);
  const failed = s.failed.splice(0);
  const failedRequests = failed.filter((q) => !expected.includes(q.status));
  const expectedRequests = failed.filter((q) => expected.includes(q.status));
  // Chrome also logs a failed request as a console error. It counts once, as the request; the console
  // line stays when there was no request to see (a favicon).
  for (const q of failed) s.failedUrls.add(stripQuery(q.url));
  const lines = s.console.splice(0).filter((m) => !(m.url && RESOURCE_ERROR.test(m.text) && s.failedUrls.has(stripQuery(m.url))));
  const errors = lines.filter((m) => m.type === "error");
  const kept = lines.length > MAX_ITEMS ? [...errors, ...lines.filter((m) => m.type !== "error")] : lines;
  const writes = s.writes.splice(0);
  const dialogs = s.dialogs.splice(0);
  return {
    console: kept.slice(0, MAX_ITEMS),
    failedRequests: failedRequests.slice(0, MAX_ITEMS),
    totals: { consoleErrors: errors.length, failedRequests: failedRequests.length },
    ...(expectedRequests.length ? { expectedRequests: expectedRequests.slice(0, MAX_ITEMS) } : {}),
    ...(writes.length ? { writes: writes.slice(0, MAX_ITEMS) } : {}),
    ...(dialogs.length ? { dialogs: dialogs.slice(0, MAX_ITEMS) } : {}),
  };
}

/** Extra evidence screenshot inside a step (e.g. a modal mid-way). Returns the run-dir-relative path. */
export async function snap(label) {
  const s = current;
  if (!s) return undefined;
  await settle(s);
  if (s.frozen) throw new Error(FROZEN);
  const p = await shot(s, `${pad(s.stepIndex)}-${slug(label)}`);
  emit("snap", { index: s.stepIndex, label, screenshot: p });
  return p;
}

/** Free-form note for the agent (e.g. "deck id 42"). */
export function note(text, data) {
  emit("note", { index: current?.stepIndex ?? 0, text: String(text), data });
}

// ---------------------------------------------------------------- expect

/**
 * Playwright's own `expect` (auto-retrying web-first assertions, plain-value matchers, `expect.poll`),
 * with the default timeout from QA_EXPECT_TIMEOUT (10 s). Inside a step, `expect.soft(...)` records
 * the failure and lets the step finish; the step is then failed but the flow continues.
 *   await expect(page.getByText("Saved")).toBeVisible();
 *   await expect(page).toHaveURL(/\/dashboard/);
 *   await expect.poll(async () => (await api.json("/api/jobs/1")).state).toBe("done");
 *   expect(value).toBe(3)
 * Not available outside Playwright's test runner: toHaveScreenshot, toMatchAriaSnapshot.
 */
export const expect = makeExpect(H.expect.configure({ timeout: EXPECT_TIMEOUT }));

function makeExpect(base) {
  const soft = (...args) => softMatchers(base(...args));
  return new Proxy(base, {
    apply: (_t, _this, args) => base(...args),
    get(t, prop) {
      if (prop === "soft") return soft;
      if (prop === "configure") return (o) => makeExpect(base.configure(o));
      return Reflect.get(t, prop);
    },
  });
}

function softMatchers(m) {
  return new Proxy(m, {
    get(t, prop) {
      const v = Reflect.get(t, prop);
      if (prop === "not" || prop === "resolves" || prop === "rejects") return softMatchers(v);
      if (typeof v !== "function") return v;
      return (...args) => {
        const record = (e) => {
          const s = current;
          if (!s || !s.soft) throw e; // outside a step: a soft assertion is a normal one
          s.soft.push(e);
        };
        try {
          const r = v.apply(t, args);
          return r && typeof r.then === "function" ? r.catch(record) : r;
        } catch (e) {
          record(e);
        }
      };
    },
  });
}

// ---------------------------------------------------------------- files

/**
 * A file for upload, read now. `p` is relative to the script file, e.g. fixture("../fixtures/report.pdf").
 * Returns { name, mimeType, buffer } (what Playwright's setInputFiles takes).
 */
export function fixture(p, mimeType) {
  const abs = path.resolve(SCRIPT_DIR, p);
  const name = path.basename(abs);
  return { name, mimeType: mimeType || guessMime(name), buffer: readFileSync(abs) };
}

/**
 * Put file(s) into a file input. `target` is a CSS selector or a locator for the <input type=file>;
 * `files` is a fixture(), a path relative to the script, or a list of them.
 */
export async function upload(page, target, files) {
  const loc = typeof target === "string" ? page.locator(target) : target;
  if (!loc || typeof loc.setInputFiles !== "function") throw new Error("upload(): pass a CSS selector or a locator for the <input type=file>");
  // Playwright can't mix paths and buffers in one call: read paths into buffers.
  const list = (Array.isArray(files) ? files : [files]).map((f) => {
    if (typeof f === "string") f = fixture(f);
    return { name: f.name, mimeType: f.mimeType || guessMime(f.name), buffer: Buffer.isBuffer(f.buffer) ? f.buffer : Buffer.from(f.buffer, "base64") };
  });
  await loc.setInputFiles(list);
}

/**
 * Save a file the app downloads when you click something:
 *   await download("export.csv", async (page) => { await page.getByText("Download CSV").click(); });
 * Waits for the download, saves it to <run dir>/artifacts/<flow>/<name> and returns that path.
 */
export async function download(name, action, { timeout = 60_000 } = {}) {
  const s = current;
  if (!s) throw new Error("download() called outside flow()");
  const [dl] = await Promise.all([s.page.waitForEvent("download", { timeout }), action(s.page)]);
  const rel = path.join("artifacts", FLOW_ID, unique(s, slugFile(name || dl.suggestedFilename())));
  await dl.saveAs(path.join(RUN_DIR, rel));
  const failure = await dl.failure().catch(() => null);
  if (failure) throw new Error(`download ${name} failed: ${failure}`);
  emit("artifact", {
    index: s.stepIndex,
    name: path.basename(rel),
    url: stripQuery(dl.url()),
    path: rel,
    bytes: statSync(path.join(RUN_DIR, rel)).size,
    suggestedFilename: dl.suggestedFilename(),
  });
  return rel;
}

/**
 * Fetch a file the app produced (PDF export, CSV...) with the browser's cookies and save it to
 * <run dir>/artifacts/<flow>/<name>. Returns the run-dir-relative path, or undefined when the
 * request failed (the error is recorded on the artifact; the step goes on).
 */
export async function artifact(name, urlOrPath, { method = "GET", headers = {}, body } = {}) {
  const s = current;
  const url = env.url(urlOrPath);
  const ev = { index: s?.stepIndex ?? 0, name: slugFile(name), url: stripQuery(url) };
  try {
    if (!s) throw new Error("artifact() called outside flow()");
    noteWrite(s, method, url);
    const res = await s.context.request.fetch(url, { method, headers, data: body, timeout: 120_000, failOnStatusCode: false });
    ev.status = res.status();
    ev.contentType = res.headers()["content-type"];
    if (res.ok()) {
      const buf = await res.body();
      ev.name = unique(s, ev.name);
      const rel = path.join("artifacts", FLOW_ID, ev.name);
      mkdirSync(path.join(RUN_DIR, "artifacts", FLOW_ID), { recursive: true });
      writeFileSync(path.join(RUN_DIR, rel), buf);
      ev.path = rel;
      ev.bytes = buf.length;
    } else {
      ev.error = `HTTP ${ev.status}`;
    }
  } catch (e) {
    ev.error = errText(e);
  }
  emit("artifact", ev);
  return ev.path;
}

// ---------------------------------------------------------------- api

/**
 * HTTP calls on the flow's browser context (Playwright's context.request): they share the browser's
 * cookies both ways. Responses are plain objects: { status, ok, url, headers, body, json() }.
 */
export const api = {
  async request(method, p, { headers, data, params, timeout } = {}) {
    const s = current;
    if (!s) throw new Error("api.* called outside flow()");
    noteWrite(s, method, env.url(p));
    const res = await s.context.request.fetch(env.url(p), { method, headers, data, params, timeout, failOnStatusCode: false });
    const buf = await res.body().catch(() => Buffer.alloc(0));
    const body = buf.toString("utf8");
    return { status: res.status(), ok: res.ok(), url: res.url(), headers: res.headers(), body, json: () => JSON.parse(body) };
  },
  get: (p, opts = {}) => api.request("GET", p, opts),
  post: (p, body, opts = {}) => api.request("POST", p, { ...opts, data: body }),
  put: (p, body, opts = {}) => api.request("PUT", p, { ...opts, data: body }),
  patch: (p, body, opts = {}) => api.request("PATCH", p, { ...opts, data: body }),
  delete: (p, opts = {}) => api.request("DELETE", p, opts),
  async json(p, opts = {}) {
    const r = await api.get(p, opts);
    if (r.status >= 400) throw new Error(`GET ${p} -> HTTP ${r.status}`);
    return r.json();
  },
};

// ---------------------------------------------------------------- internals

const FROZEN = "the page stopped responding (a script blocks it, or a dialog is still open)";
const RESOURCE_ERROR = /^Failed to load resource/; // Chrome's console line for a failed request; its text doesn't name the URL
/** Is this request left out of the evidence (qa.config.json ignoreRequests)? Exported for the crawl. */
export const ignored = (url) => IGNORE.some((p) => String(url).includes(p));

/** In a read-only run: keep a request that may change data. */
function noteWrite(state, method, url) {
  if (READ_ONLY && !/^(GET|HEAD|OPTIONS)$/i.test(method) && !ignored(url)) state.writes.push({ method: method.toUpperCase(), url: stripQuery(url).slice(0, 300) });
}

/** An error object that isn't a built-in Error (axios's, minified) is logged as its class name, "D": add its message. */
async function addMessages(m, entry) {
  for (const arg of m.args()) {
    if (!/^[\w$]+$/.test(String(arg))) continue;
    const message = await arg.evaluate((x) => (typeof x?.message === "string" ? x.message : "")).catch(() => "");
    if (message) entry.text = `${entry.text}: ${message}`.slice(0, 500);
  }
}

/**
 * page.evaluate() for the evidence: undefined when it fails or takes over `ms`. A page whose main thread a
 * script blocks never answers, so the first call without an answer marks it frozen and the rest are skipped.
 */
async function ask(state, fn, arg, ms = 5000, evaluate = (...a) => state.page.evaluate(...a)) {
  if (state.frozen) return undefined;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      state.frozen = true;
      resolve();
    }, ms);
  });
  try {
    return await Promise.race([evaluate(fn, arg).catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

const STILL_CAP_MS = 2000;
// In the page: wait (at most `cap` ms) until there is something to see (a single-page app starts out empty), the scroll
// position rests and no animation or transition runs that ends within that time. Endless ones and long ones (a toast's
// countdown) aren't waited for, nor a second time a page that stays empty.
const STILL = async (cap) => {
  const until = performance.now() + cap;
  const seen = (el) => el.shadowRoot || (/^(img|svg|canvas|video|iframe|embed|object|input|button|select|textarea)$/.test(el.localName) && el.getClientRects().length);
  const empty = () => /^http/.test(location.protocol) && !window.__qaEmpty && document.body && !document.body.innerText?.trim() && ![...document.body.querySelectorAll("*")].some(seen);
  const busy = () => document.getAnimations().some((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime - a.currentTime < until - performance.now());
  for (let at = null; performance.now() < until; ) {
    const now = `${scrollX},${scrollY}`;
    if (now === at && !busy() && !empty()) break;
    at = now;
    await new Promise((r) => setTimeout(r, 60));
  }
  if (empty()) window.__qaEmpty = true;
  return true;
};

/** Before a screenshot: let the page come to rest, or find out that it's frozen. */
async function settle(state) {
  for (let tries = 0; tries < 4; tries++) {
    if ((await ask(state, STILL, STILL_CAP_MS, STILL_CAP_MS + 5000)) || state.frozen) return;
    // No answer because the step's last click was still navigating: go on with the page it lands on. The pause
    // lets that navigation arrive; until then the old page's "load" counts and its context fails once more.
    await sleepMs(100);
    await state.page.waitForLoadState("load", { timeout: 5000 }).catch(() => {});
  }
}

// Tag the controls of labels that mention a secret, so the mask selector covers them too.
const TAG_LABELLED_SECRETS = () => {
  for (const lbl of window.__qaFind?.(document, "label") ?? document.querySelectorAll("label")) {
    if (/key(?!word)|token|secret|password/i.test(lbl.textContent || "") && lbl.control) lbl.control.setAttribute("data-qa-mask-auto", "");
  }
};

// Step screenshots are cheap by default (viewport, JPEG) so watching a run sees each one at once.
async function shot(state, name, { full = false, png = false, clip, timeout = 15_000 } = {}) {
  const rel = `screens/${FLOW_ID}/${unique(state, name)}.${png ? "png" : "jpg"}`;
  await ask(state, TAG_LABELLED_SECRETS);
  await state.page.screenshot({
    path: path.join(RUN_DIR, rel),
    fullPage: full,
    clip,
    mask: [state.page.locator(MASK_SELECTOR)],
    maskColor: "#111111",
    timeout,
    ...(png ? { type: "png" } : { type: "jpeg", quality: 80 }),
  });
  return rel;
}

const SCREENS_MAX = 6; // a page that goes on below this is cut, and the step says so
/**
 * In the page: what there is to scroll. The window, or, when that has (almost) nothing to scroll, the largest element
 * that does: many dashboards scroll their main area. Not a list box or a narrow menu, nor what lies under a dialog.
 */
const FIND_SCROLLER = () => {
  // Also inside web components: their shadow DOM is a tree of its own.
  const all = (root) => [...root.querySelectorAll("*")].flatMap((el) => (el.shadowRoot ? [el, ...all(el.shadowRoot)] : el));
  const holds = (el, node) => {
    while (node && node !== el) node = node.assignedSlot ?? node.parentNode ?? node.host;
    return !!node;
  };
  const tall = document.documentElement.scrollHeight;
  let inner = null;
  let most = (innerWidth * innerHeight) / 4;
  for (const el of tall < innerHeight * 1.1 ? all(document) : []) {
    if (el.scrollHeight < el.clientHeight * 1.1 || !/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
    const box = el.getBoundingClientRect();
    const [left, top] = [Math.max(box.left, 0), Math.max(box.top, 0)];
    const [width, height] = [Math.min(box.right, innerWidth) - left, Math.min(box.bottom, innerHeight) - top];
    if (width <= 0 || height <= 0 || width * height < most || !holds(el, el.getRootNode().elementFromPoint(left + width / 2, top + height / 2))) continue;
    inner = el;
    most = width * height;
  }
  window.__qaScroller = inner; // for SCROLL_TO
  return inner ? { inner: true, at: inner.scrollTop, height: inner.clientHeight, tall: inner.scrollHeight } : { width: innerWidth, height: innerHeight, tall };
};
// In the page: scroll to `y`, then wait (at most `cap` ms) for the images that brings into view: lazy ones load now.
const SCROLL_TO = async ([y, cap]) => {
  (window.__qaScroller ?? window).scrollTo({ top: y, behavior: "instant" });
  const until = performance.now() + cap;
  const loading = (img) => !img.complete && img.getBoundingClientRect().bottom > 0 && img.getBoundingClientRect().top < innerHeight;
  const images = () => [...document.images, ...(window.__qaScroller?.getRootNode().querySelectorAll("img") ?? [])];
  do await new Promise((r) => setTimeout(r, 100));
  while (performance.now() < until && images().some(loading));
};

/**
 * A page taller than the window, one screen per image: a tall page in a single image can't be read at
 * normal size. Emits each as an extra screenshot and returns { shown, total }, or undefined for a page
 * that fits. After SCREENS_TIMEOUT it stops where it is: a slow page doesn't hold up the flow.
 * `full`: cut out of the full-page picture without touching the page (the flow goes on using
 * it), from 3 screens up. Otherwise the page is scrolled like a person would, from the second screen on.
 * An element that scrolls inside the page has no full picture: `full` scrolls it too, and back afterwards.
 */
async function screenByScreen(state, index, name, full) {
  const size = await ask(state, FIND_SCROLLER);
  if (!size) return undefined;
  const { width, height, tall, inner, at } = size;
  const cut = full && !inner;
  const total = Math.ceil(tall / height);
  if (total < (cut ? 3 : 2)) return undefined;
  const until = Date.now() + SCREENS_TIMEOUT;
  let shown = cut || at ? 0 : 1; // the step's own screenshot is the first one
  while (shown < Math.min(total, SCREENS_MAX) && Date.now() < until) {
    const y = shown * height;
    if (!cut) {
      await ask(state, SCROLL_TO, [y, STILL_CAP_MS]);
      await ask(state, STILL, STILL_CAP_MS);
    }
    if (state.frozen) break;
    const timeout = Math.min(15_000, Math.max(1, until - Date.now()));
    const p = await shot(state, `${name}-screen-${shown + 1}`, { timeout, ...(cut ? { full, clip: { x: 0, y, width, height: Math.min(height, tall - y) } } : {}) }).catch(() => null);
    if (!p || state.done) break;
    shown++;
    emit("snap", { index, label: `screen ${shown} of ${total}`, screenshot: p });
  }
  if (full && inner) await ask(state, SCROLL_TO, [at, 0]);
  return shown ? { shown, total } : undefined;
}

// Web vitals of the current document, kept on window.__qaVitals by buffered PerformanceObservers
// (an init script, so they run before the page's own scripts; a navigation starts over):
//   lcp  largest-contentful-paint startTime in ms since navigation (null: nothing painted yet)
//   cls  cumulative layout shift as Chrome reports it: the largest session window (shifts < 1 s
//        apart, 5 s at most), leaving out shifts right after user input (hadRecentInput)
const VITALS_INIT = () => {
  if (window !== window.top || window.__qaVitals) return;
  const v = (window.__qaVitals = { lcp: null, cls: 0 });
  let win = 0;
  let first = 0;
  let last = 0;
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) v.lcp = e.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.hadRecentInput) continue;
        if (win && e.startTime - last < 1000 && e.startTime - first < 5000) win += e.value;
        else {
          win = e.value;
          first = e.startTime;
        }
        last = e.startTime;
        if (win > v.cls) v.cls = win;
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {}
};

/** { lcp, cls } for the step's page (lcp in whole ms, cls to 4 places), or undefined when unknown. */
const readVitals = (state) =>
  ask(state, () => {
    const v = window.__qaVitals;
    return v ? { lcp: v.lcp == null ? null : Math.round(v.lcp), cls: Math.round(v.cls * 10000) / 10000 } : undefined;
  });

// Playwright's own screenshot-mask overlays (gone after the capture, excluded in case one lingers).
const A11Y_EXCLUDE = ["x-pw-glass", "x-pw-highlight", "x-pw-tooltip"];

/**
 * Run axe-core on the step's page: { violations } (new ones at or above the impact level, at most
 * A11Y_MAX_TARGETS targets each) or { error } when axe couldn't run (a closed page, a timeout).
 */
async function a11yCheck(state) {
  if (!H.axeSource) return { error: "accessibility check failed: axe-core isn't installed" };
  const run = async () => {
    const page = state.page;
    // Once per document (a navigation drops it); the marker keeps an app's own copy of axe from being used.
    if (!(await page.evaluate(() => window.__qaAxe === true).catch(() => false))) await page.evaluate(`${H.axeSource};window.__qaAxe=true;`);
    return page.evaluate(
      ([exclude]) =>
        window.axe
          .run({ exclude: exclude.map((x) => [x]) }, { resultTypes: ["violations"] })
          .then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, targets: v.nodes.map((n) => n.target.flat().join(" >>> ")), why: v.nodes.map((n) => n.failureSummary) }))),
      [A11Y_EXCLUDE],
    );
  };
  // The step's last click was still navigating: check the page it lands on instead.
  const retry = async (e) => {
    if (!/context was destroyed|navigat/i.test(String(e?.message))) throw e;
    await state.page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
    await settle(state);
    return run();
  };
  let timer;
  try {
    const found = await Promise.race([run().catch(retry), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`axe took over ${fmtMs(A11Y_TIMEOUT)}`)), A11Y_TIMEOUT)))]);
    const violations = [];
    // The page is part of the key: "img" on another page is another image. Same for a `#/route` of a hash router.
    const url = safe(() => new URL(state.page.url()));
    const at = url ? url.pathname + (/^#!?\//.test(url.hash) ? url.hash : "") : "";
    for (const v of found) {
      if (IMPACTS.indexOf(v.impact) < A11Y_MIN) continue;
      const fresh = v.targets.filter((t) => !state.a11ySeen.has(`${at}|${v.id}|${t}`));
      if (!fresh.length) continue;
      for (const t of fresh) state.a11ySeen.add(`${at}|${v.id}|${t}`);
      // What axe measured on the first element (a contrast ratio and its limit, a missing attribute).
      const summary = String(v.why[v.targets.indexOf(fresh[0])] ?? "").replace(/\s+/g, " ").slice(0, 300);
      violations.push({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, nodes: fresh.length, targets: fresh.slice(0, A11Y_MAX_TARGETS), ...(summary ? { summary } : {}) });
    }
    return { violations };
  } catch (e) {
    return { error: `accessibility check failed: ${errText(e)}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * In the page, from its start: what innerText and querySelectorAll() leave out, the open shadow DOM of web components.
 * __qaFind(root, css): the elements under `root` that match, in components too. __qaShadow(el): [host, text] for each
 * component in it (or el itself) that is on screen and has text of its own, in the order of the page.
 */
const SHADOW_INIT = () => {
  if (window.__qaFind) return;
  // Not just el.shadowRoot: a form's field of that name would be in the way.
  const inside = (el) => (el.shadowRoot instanceof ShadowRoot ? el.shadowRoot : null);
  const hosts = (root) => [...root.querySelectorAll("*")].filter(inside).flatMap((el) => [el, ...hosts(inside(el))]);
  window.__qaFind = (root, css) => [root, ...hosts(root).map(inside)].flatMap((r) => [...r.querySelectorAll(css)]);
  const display = (el) => getComputedStyle(el).display;
  const shown = (el) => {
    while (el && display(el) === "contents") el = el.assignedSlot ?? el.parentElement ?? el.getRootNode().host; // it has no box of its own
    return !!el?.getClientRects().length;
  };
  // The innerText of each node, unchanged: what is masked is looked for in it. (That of an element that isn't rendered is
  // all of its text, so those are left out.)
  const text = (nodes) => {
    let out = "";
    const add = (s) => (out += /\S$/.test(out) ? s : s.trimStart());
    for (const n of nodes) {
      if (n.nodeType === Node.TEXT_NODE) add(n.data.replace(/\s+/g, " "));
      else if (n.localName === "br") out += "\n";
      else if (n.nodeType !== Node.ELEMENT_NODE || /^(style|script|template)$/.test(n.localName) || (n.localName === "slot" && n.assignedNodes().length)) continue;
      else if (display(n) === "contents") add(text(n.childNodes));
      else if (n.getClientRects().length && n.innerText?.trim()) {
        if (display(n).startsWith("inline")) add(n.innerText);
        else out = `${out.trimEnd()}\n${n.innerText.trim()}\n`;
      }
    }
    return out;
  };
  window.__qaShadow = (el) => {
    try {
      return [...(inside(el) ? [el, ...hosts(inside(el))] : []), ...hosts(el)]
        .filter((x) => !x.localName.startsWith("x-pw-") && shown(x)) // x-pw-: Playwright's own overlays
        .map((x) => [x, text(inside(x).childNodes).replace(/\n{3,}/g, "\n\n").trim()])
        .filter(([, t]) => t);
    } catch {
      return []; // the page replaced what this needs
    }
  };
};

/**
 * In the page: its title and text with [MASKED] for what is black in the screenshot (values typed into secret fields,
 * the text of masked elements). `hidden`: the same for an error text, as [text, replacement]; there a typed value or a
 * short text counts only as the whole value (Received: "42").
 */
const READ_PAGE = (masked, limit) => {
  const GAP = "\0"; // [MASKED] only at the end: a masked "A" must not hit that word
  const read = (el) => (el?.innerText ?? el?.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
  const typed = (el) => (typeof el.value === "string" ? el.value : "");
  // As it is in the HTML too, without CSS capitals: so it's in the title and in what expect() received (which reads the
  // shadow DOM of components after what is in them).
  const raw = (n) => (n.nodeType === Node.TEXT_NODE ? n.data : /^(style|script|noscript)$/.test(n.localName) ? "" : [...n.childNodes, n.shadowRoot].map((x) => (x instanceof Node ? raw(x) : "")).join(""));
  const plain = (el) => raw(el).replace(/\s+/g, " ").trim();
  const parts = (el) => window.__qaShadow?.(el) ?? []; // the text of the components in it
  // What is put into a slot of a masked element is black with it.
  const slots = (el) => [...(el.localName === "slot" ? [el] : []), ...(el.querySelectorAll?.("slot") ?? [])];
  const black = new Set(masked.flatMap((el) => [el, ...slots(el).flatMap((s) => s.assignedNodes({ flatten: true }))]));
  const shorts = new Map(); // document or shadow DOM -> [element, text] of those under 4 characters in it
  const texts = new Set([...black].flatMap((el) => {
    const own = read(el);
    const root = el.getRootNode();
    if (own && own.length < 4) shorts.set(root, [...(shorts.get(root) ?? []), [el, own]]);
    return [own, plain(el), ...(el.nodeType === Node.ELEMENT_NODE ? parts(el).map(([, t]) => t) : [])];
  }).filter(Boolean));
  // Also what is typed into the fields of a masked element, but not the fixed values of its other controls ("on", "Save").
  const fields = "textarea, input:not([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset], [type=image], [type=hidden], [type=range])";
  const values = [...new Set([...black].flatMap((el) => [el, ...(el.querySelectorAll?.(fields) ?? [])]).map(typed))].filter(Boolean);
  // Under 4 characters would hit ordinary text. The longest first, as one may be part of another.
  const long = [...texts, ...values].filter((x) => x.length >= 4).sort((a, b) => b.length - a.length);
  const swap = (swaps) => (text) => swaps.reduce((t, [from, to]) => t.split(from).join(to), text);
  const known = long.map((x) => [x, GAP]);
  const title = swap(known)(document.title).split(/([^\p{L}\p{N}]+)/u).map((word) => (texts.has(word) ? GAP : word)).join("");
  // The short ones only in the text around them: as a line or table cell of their own, inside a line wherever they are.
  // `whole`: the text of the page or of one component (`root`: its shadow DOM), the long ones gone from it already.
  const hide = (whole, root) => {
    const swaps = [];
    for (const [el, own] of shorts.get(root) ?? []) {
      let near = el;
      while (near && read(near).length < 4) near = near.parentElement;
      const from = swap(swaps)(near ? swap(known)(read(near)) : whole);
      const alone = from.split(/([\t\n])/).map((x) => (x.trim() === own ? GAP : x)).join("");
      const inline = el.nodeType === Node.TEXT_NODE || /^(inline|contents)/.test(getComputedStyle(el).display);
      swaps.push([from, inline || alone === from ? from.split(own).join(GAP) : alone]);
    }
    return swap(swaps)(whole);
  };
  const covered = (el) => {
    while (el && !black.has(el)) el = el.assignedSlot ?? el.parentElement ?? el.getRootNode().host; // as it is drawn
    return !!el;
  };
  const show = (text) => text.split(GAP).join("[MASKED]");
  const END = "\u0001"; // the long ones are looked for once in all texts together: there can be thousands of components
  const all = [[null, read(document.body)], ...parts(document.documentElement)];
  const clean = swap(known)(all.map(([, own]) => own).join(END)).split(END);
  const page = all.map(([host], i) => (host && covered(host) ? GAP : hide(clean[i] ?? "", host ? host.shadowRoot : document)));
  const t = show(page.filter(Boolean).join("\n\n"));
  return {
    title: show(title),
    text: t.slice(0, limit),
    ...(t.length > limit ? { textLength: t.length } : {}), // only when the text is cut: how long it really is
    hidden: [...values, ...texts].map((x) => (texts.has(x) && x.length >= 4 ? [x, "[MASKED]"] : [`"${x}"`, '"[MASKED]"'])),
  };
};

async function pageInfo(state) {
  const url = safe(() => state.page.url());
  await ask(state, TAG_LABELLED_SECRETS);
  // Through the locator that masks the screenshot, so both cover the same elements.
  const seen = await ask(state, READ_PAGE, TEXT_LIMIT, 5000, (...a) => state.page.locator(MASK_SELECTOR).evaluateAll(...a));
  const { hidden = [], ...info } = seen ?? {};
  for (const [from, to] of hidden) state.hidden.set(from, to);
  return { url, ...info };
}

function toMs(v) {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number") return v;
  if (/^\d+$/.test(String(v).trim())) return Number(v);
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(v).trim());
  return m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2]] : undefined;
}
function fmtMs(ms) {
  return ms % 60_000 === 0 ? `${ms / 60_000}m` : ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}
function safe(f) {
  try {
    return f();
  } catch (_) {
    return undefined;
  }
}
async function safeAsync(f) {
  try {
    return await f();
  } catch (_) {
    return undefined;
  }
}
/**
 * An error's own lines (expected, received, a diff), then from Playwright's call log what it waited for and what was in
 * the way. `hidden`: the flow's masked texts.
 */
function errText(e, hidden = []) {
  let message = String(e?.message ?? e);
  for (const [from, to] of [...hidden].sort((a, b) => b[0].length - a[0].length)) message = message.split(from).join(to);
  const [own, log = ""] = message.split(/^Call log:$/im);
  const lines = own.split("\n").filter((l) => l.trim()).slice(0, 40); // the diff of a long list has what was received at its end
  const find = (re) => log.split("\n").find((l) => re.test(l))?.trim().replace(/^- /, "");
  const waited = lines.some((l) => /^Locator:/.test(l)) ? undefined : find(/waiting for (?!element to be)|navigating to/);
  const why = find(/intercepts pointer events|not (visible|enabled|stable)|outside of the viewport/);
  return [...lines, waited, why].filter(Boolean).join("\n").slice(0, 2000);
}
function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function pad(n) {
  return String(n).padStart(2, "0");
}
function stripQuery(u) {
  return String(u).replace(/\?.*$/, "");
}
/** A name not used yet in this flow: the second "menu" is menu-2, the second export.csv export-2.csv. */
function unique(state, file) {
  const { name, ext } = path.parse(file);
  let out = file;
  for (let n = 2; state.names.has(out.toLowerCase()); n++) out = `${name}-${n}${ext}`;
  state.names.add(out.toLowerCase());
  return out;
}
/** A label without secret values, for a file name (a harness from before 0.7.0 doesn't say which they are). */
const redacted = (s) => H.redact?.(String(s)) ?? String(s);
/** A file name from a label in any language: letters, marks and digits stay, Latin ones lose their accents. */
export function slug(s) {
  const name = redacted(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/(?<=\p{Script=Latin})\p{M}+/gu, "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return [...name].slice(0, 60).join("") || "x";
}
function slugFile(s) {
  const name = [...redacted(s).normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-")].slice(0, 100);
  while (Buffer.byteLength(name.join("")) > 200) name.pop(); // a file name can have 255 bytes, not characters
  return name.join("") || "file";
}
function guessMime(name) {
  const ext = (String(name).split(".").pop() || "").toLowerCase();
  return (
    {
      pdf: "application/pdf",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      svg: "image/svg+xml",
      txt: "text/plain",
      csv: "text/csv",
      json: "application/json",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    }[ext] || "application/octet-stream"
  );
}
