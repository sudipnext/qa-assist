// qa-assist Playwright runtime. Copied into <repo>/qa-assist/lib/qa.mjs by `qa-assist init`; refresh
// with `qa-assist update`. Runs under the qa-assist harness (src/harness.mjs), which launches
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
// console errors, failed requests, web vitals (LCP, CLS) and timing. Everything is printed as `QA_EVENT {json}` lines on
// stdout (step-start when a step begins, step when it ends), which the qa-assist runner shows live
// and turns into results.json. The runner, not this file, decides pass/fail.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const VERSION = "1.0.0";

const H = globalThis.__qaHost;
if (!H || !H.browser || !H.expect) {
  throw new Error("qa.mjs runs under the qa-assist harness: use `qa-assist run`, not `node <script>`");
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
const A11Y_ON = E.QA_A11Y !== "off" && typeof H.axeSource === "string" && H.axeSource.length > 0;
const A11Y_MIN = Math.max(0, IMPACTS.indexOf(E.QA_A11Y_IMPACT || "serious"));
const A11Y_TIMEOUT = Number(E.QA_A11Y_TIMEOUT || 15000);
const A11Y_MAX_TARGETS = 5;
const SECRET_WORDS = ["key", "token", "secret", "password", "passwd", "credential"];
const SECRET_ATTRS = ["name", "id", "placeholder", "aria-label", "autocomplete"];
const MASK_SELECTOR = [
  "input[type=password]",
  "[data-qa-mask]",
  "[data-qa-mask-auto]", // controls of labels that mention a secret, tagged just before each capture
  ...SECRET_ATTRS.flatMap((a) => SECRET_WORDS.map((w) => `input[${a}*="${w}" i]`)),
  ...(E.QA_MASK_SELECTORS ? E.QA_MASK_SELECTORS.split("||").filter(Boolean) : []),
].join(", ");

// ---------------------------------------------------------------- env

/** Environment helpers. Values come from qa-assist/.env.qa (loaded by the runner) and the shell. */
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
    if (v === undefined || v === "") throw new QaSkip(`${name} is not set in qa-assist/.env.qa`);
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

let current = null; // { page, context, stepIndex, console, failed, soft, anyFailed, done }

/**
 * Wrap a flow body. `fn` receives { page, context, browser, env, api }. One browser context per flow,
 * with `baseURL` set, so `page.goto("/login")` works too. Options:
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
    const page = await context.newPage();
    // a11ySeen: rule id + target already reported in this flow, so a later step doesn't repeat it.
    const state = { page, context, stepIndex: 0, console: [], failed: [], soft: null, anyFailed: false, done: false, a11ySeen: new Set() };
    current = state;
    page.on("console", (m) => {
      const type = m.type();
      if (type === "error" || type === "warning" || type === "assert") state.console.push({ type, text: String(m.text()).slice(0, 500) });
    });
    page.on("pageerror", (e) => state.console.push({ type: "error", text: `[pageerror] ${String(e?.message ?? e).slice(0, 480)}` }));
    page.on("response", (r) => {
      const s = r.status();
      if (s >= 400) state.failed.push({ status: s, method: safe(() => r.request().method()), url: r.url().slice(0, 300) });
    });
    page.on("requestfailed", (r) => state.failed.push({ status: 0, method: safe(() => r.method()), url: r.url().slice(0, 300), error: safe(() => r.failure()?.errorText) }));

    const started = Date.now();
    emit("flow-start", { title, baseUrl: env.baseUrl, viewport: vp, runtime: VERSION, timeoutMs });
    let status = "passed";
    let error;
    let timer;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new QaTimeout(`flow timed out after ${fmtMs(timeoutMs)}`)), timeoutMs);
    });
    try {
      await Promise.race([fn({ page, context, browser: H.browser, env, api }), timedOut]);
    } catch (e) {
      if (e instanceof QaSkip || e?.name === "QaSkip") {
        status = "skipped";
        error = e.message;
      } else if (e?.name === "QaStepFailed") {
        status = "failed";
        error = e.message;
      } else {
        status = "failed";
        error = e?.name === "QaTimeout" ? e.message : errText(e);
        await shot(state, "flow-error", { full: true, png: true }).catch(() => {});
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
      await page.close().catch(() => {});
      await context.close().catch(() => {});
    }
  };
}

/**
 * One user-visible action. Options:
 *   expect      what the screen should show afterwards, in plain words. The agent judges the
 *               screenshot against it; scripted assertions inside `fn` are what pass/fail the step.
 *   screenshot  true (default: the viewport) | false | "full" (the whole page)
 *   soft        true: a failure is recorded but the flow continues (not with run --fail-fast)
 *   skip        a reason: the step is recorded as skipped and `fn` doesn't run; the flow goes on.
 *               For a build-only reuse switch: `QA_REUSE_<THING>=<id>` (`qa-assist run --only <id>
 *               --env QA_REUSE_DECK=<id>`) skips the steps that create the costly item, e.g.
 *               `{ skip: REUSE && "reusing deck " + REUSE }`, and a `setup:` step opens it instead.
 *               (`skip()` inside a step skips the whole flow: that's for a missing key or feature.)
 *   a11y        false: no accessibility check after this step (qa.config.json checks.a11y turns it
 *               off for every step). Otherwise axe-core runs on the page once the screenshot is taken
 *               and the step records the violations at or above checks.a11yImpact that no earlier
 *               step of this flow reported (same rule on the same element).
 * A failed `expect.soft(...)` inside `fn` fails the step but lets the flow continue, like `soft`.
 */
export async function step(name, fn, opts = {}) {
  const s = current;
  if (!s) throw new Error("step() called outside flow()");
  const index = ++s.stepIndex;
  s.console = [];
  s.failed = [];
  emit("step-start", { index, name, expect: opts.expect });
  if (opts.skip) {
    emit("step", { index, name, status: "skipped", error: String(opts.skip), ms: 0, expect: opts.expect });
    return;
  }
  if (TRACE !== "off") await safeAsync(() => s.context.tracing.group(`${index}. ${name}`));
  const started = Date.now();
  let status = "passed";
  let error;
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
    error = errText(e);
  }
  const softErrors = s.soft ?? [];
  s.soft = null;
  const softOnly = status === "passed" && softErrors.length > 0;
  if (softErrors.length) {
    status = "failed";
    error = [error, ...softErrors].filter(Boolean).join("\n");
  }
  const ms = Date.now() - started;
  if (TRACE !== "off") await safeAsync(() => s.context.tracing.groupEnd());
  if (s.done) throw new QaTimeout("flow already ended");
  // Let late console errors / responses arrive before collecting.
  await sleepMs(150);
  let screenshot;
  if (opts.screenshot !== false) {
    screenshot = await shot(s, `${pad(index)}-${slug(name)}${status === "failed" ? "-FAILED" : ""}`, { full: opts.screenshot === "full" }).catch(
      (e) => (console.error(`screenshot failed: ${errText(e)}`), undefined),
    );
  }
  const info = await pageInfo(s.page);
  const vitals = await readVitals(s.page);
  if (s.done) throw new QaTimeout("flow already ended");
  // After the screenshot, so axe's work never shows in it. Absent when off or opted out.
  const a11y = A11Y_ON && opts.a11y !== false ? await a11yCheck(s) : undefined;
  if (s.done) throw new QaTimeout("flow already ended");
  if (status === "failed") s.anyFailed = true;
  emit("step", {
    index,
    name,
    status,
    error,
    ms,
    expect: opts.expect,
    screenshot,
    ...info,
    console: s.console.slice(0, 30),
    failedRequests: s.failed.slice(0, 30),
    ...(vitals ? { vitals } : {}),
    ...(a11y ? (a11y.error ? { a11y: [], a11yError: a11y.error } : { a11y: a11y.violations }) : {}),
  });
  if (status === "failed" && (FAIL_FAST || !(opts.soft || softOnly))) throw new QaStepFailed(`step ${index} "${name}": ${error}`);
}

/** Extra evidence screenshot inside a step (e.g. a modal mid-way). Returns the run-dir-relative path. */
export async function snap(label) {
  const s = current;
  if (!s) return undefined;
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
          s.soft.push(`soft assertion: ${errText(e)}`);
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
  const rel = path.join("artifacts", FLOW_ID, slugFile(name || dl.suggestedFilename()));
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
    const res = await s.context.request.fetch(url, { method, headers, data: body, timeout: 120_000, failOnStatusCode: false });
    ev.status = res.status();
    ev.contentType = res.headers()["content-type"];
    if (res.ok()) {
      const buf = await res.body();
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

// Tag the controls of labels that mention a secret, so the mask selector covers them too.
const TAG_LABELLED_SECRETS = () => {
  for (const lbl of Array.from(document.querySelectorAll("label"))) {
    if (/key|token|secret|password/i.test(lbl.textContent || "") && lbl.control) lbl.control.setAttribute("data-qa-mask-auto", "");
  }
};

// Step screenshots are cheap by default (viewport, JPEG) so watching a run sees each one at once.
async function shot(state, name, { full = false, png = false } = {}) {
  const rel = `screens/${FLOW_ID}/${name}.${png ? "png" : "jpg"}`;
  await state.page.evaluate(TAG_LABELLED_SECRETS).catch(() => {});
  await state.page.screenshot({
    path: path.join(RUN_DIR, rel),
    fullPage: full,
    mask: [state.page.locator(MASK_SELECTOR)],
    maskColor: "#111111",
    timeout: 15_000,
    ...(png ? { type: "png" } : { type: "jpeg", quality: 80 }),
  });
  return rel;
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
async function readVitals(page) {
  return page
    .evaluate(() => {
      const v = window.__qaVitals;
      return v ? { lcp: v.lcp == null ? null : Math.round(v.lcp), cls: Math.round(v.cls * 10000) / 10000 } : undefined;
    })
    .catch(() => undefined);
}

// Playwright's own screenshot-mask overlays (gone after the capture, excluded in case one lingers).
const A11Y_EXCLUDE = ["x-pw-glass", "x-pw-highlight", "x-pw-tooltip"];

/**
 * Run axe-core on the step's page: { violations } (new ones at or above the impact level, at most
 * A11Y_MAX_TARGETS targets each) or { error } when axe couldn't run (a closed page, a timeout).
 */
async function a11yCheck(state) {
  const run = async () => {
    const page = state.page;
    // Once per document (a navigation drops it); the marker keeps an app's own copy of axe from being used.
    if (!(await page.evaluate(() => window.__qaAxe === true).catch(() => false))) await page.evaluate(`${H.axeSource};window.__qaAxe=true;`);
    return page.evaluate(
      ([exclude]) =>
        window.axe
          .run({ exclude: exclude.map((x) => [x]) }, { resultTypes: ["violations"] })
          .then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, targets: v.nodes.map((n) => n.target.flat().join(" >>> ")) }))),
      [A11Y_EXCLUDE],
    );
  };
  let timer;
  try {
    const found = await Promise.race([run(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`axe took over ${fmtMs(A11Y_TIMEOUT)}`)), A11Y_TIMEOUT)))]);
    const violations = [];
    for (const v of found) {
      if (IMPACTS.indexOf(v.impact) < A11Y_MIN) continue;
      const fresh = v.targets.filter((t) => !state.a11ySeen.has(`${v.id}|${t}`));
      if (!fresh.length) continue;
      for (const t of fresh) state.a11ySeen.add(`${v.id}|${t}`);
      violations.push({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, nodes: fresh.length, targets: fresh.slice(0, A11Y_MAX_TARGETS) });
    }
    return { violations };
  } catch (e) {
    return { error: `accessibility check failed: ${errText(e)}` };
  } finally {
    clearTimeout(timer);
  }
}

async function pageInfo(page) {
  const out = {};
  out.url = safe(() => page.url());
  out.title = await page.title().catch(() => undefined);
  await page.evaluate(TAG_LABELLED_SECRETS).catch(() => {});
  out.text = await page
    .evaluate(
      ([limit, sel]) => {
        let t = (document.body ? document.body.innerText : "").replace(/\n{3,}/g, "\n\n").trim();
        // Never ship values typed into secret fields.
        for (const el of Array.from(document.querySelectorAll(sel))) if (el.value) t = t.split(el.value).join("[MASKED]");
        return t.slice(0, limit);
      },
      [TEXT_LIMIT, MASK_SELECTOR],
    )
    .catch(() => undefined);
  return out;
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
function errText(e) {
  return String(e?.message ?? e).split("\n").slice(0, 6).join("\n").slice(0, 1200);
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
export function slug(s) {
  return (
    String(s)
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "x"
  );
}
function slugFile(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 100) || "file";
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
