#!/usr/bin/env node
// qa-assist Playwright harness: runs one flow script.
//
//   node src/harness.mjs <script path>
//
// Env in (set by the runner): QA_RUN_DIR, QA_FLOW_ID, QA_BASE_URL, QA_HEADED, QA_BROWSER_PATH,
// QA_VIEWPORT_WIDTH / QA_VIEWPORT_HEIGHT, QA_FAIL_FAST, QA_MASK_SELECTORS, QA_EXPECT_TIMEOUT,
// QA_FLOW_TIMEOUT, QA_TRACE (on-failure | off), QA_A11Y (warn | fail | off), QA_A11Y_IMPACT, plus the
// .env.qa values.
//
// Launches Chromium, puts { browser, expect, ... } on globalThis.__qaHost (the runtime, lib/qa.mjs,
// imports nothing from Playwright: user repos have no node_modules), imports the script and runs
// its default export. Events go to stdout as `QA_EVENT {json}` lines. Exit 0 whatever the flow did
// (the runner judges from the events); non-zero only when the harness itself can't work.
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";
import { parseDuration } from "./flows.mjs";

const require_ = createRequire(import.meta.url);
const HARNESS_GRACE_MS = 30_000; // after the flow timeout: flow() gets this long to write its own flow-end

export function flowTimeoutMs(value) {
  if (value === undefined || value === "") return 10 * 60_000;
  if (/^\d+$/.test(String(value).trim())) return Number(value);
  return parseDuration(value) ?? 10 * 60_000;
}

async function main(argv) {
  const scriptArg = argv[0];
  if (!scriptArg || scriptArg === "--help" || scriptArg === "-h") {
    console.error("usage: node src/harness.mjs <script path>");
    return 2;
  }
  const scriptPath = path.resolve(scriptArg);
  const E = process.env;
  const flowId = E.QA_FLOW_ID || "flow";
  const timeoutMs = flowTimeoutMs(E.QA_FLOW_TIMEOUT);

  const started = Date.now();
  let seq = 0;
  const host = {
    harness: "1.0.0",
    env: E,
    scriptPath,
    runDir: path.resolve(E.QA_RUN_DIR || "."),
    flowId,
    flowTimeoutMs: timeoutMs,
    browser: null,
    expect,
    // axe-core's browser bundle: the runtime injects it into the page after each step (none when off).
    axeSource: E.QA_A11Y === "off" ? null : axeSource(),
    flowEnded: false,
    emit(type, data = {}) {
      if (type === "flow-end") host.flowEnded = true;
      process.stdout.write("QA_EVENT " + JSON.stringify({ type, flow: flowId, seq: seq++, vu: 1, iter: 0, t: Date.now(), ...data }) + "\n");
    },
  };
  const endWith = (error) => {
    if (!host.flowEnded) host.emit("flow-end", { title: flowId, status: "failed", error, ms: Date.now() - started });
  };

  const headed = /^(1|true|yes)$/i.test(E.QA_HEADED || "");
  try {
    host.browser = await chromium.launch({ headless: !headed, ...(E.QA_BROWSER_PATH ? { executablePath: E.QA_BROWSER_PATH } : {}) });
  } catch (e) {
    console.error(`qa-assist harness: could not launch Chromium: ${String(e?.message ?? e).split("\n")[0]}`);
    console.error("Install it with `npx playwright install chromium`, or set browser.executablePath in qa.config.json.");
    return 3;
  }
  globalThis.__qaHost = host;

  let timer;
  try {
    let mod;
    try {
      mod = await import(pathToFileURL(scriptPath).href);
    } catch (e) {
      endWith(`script failed to load: ${errText(e)}`);
      return 0;
    }
    if (typeof mod.default !== "function") {
      endWith("script has no default export: use `export default flow(\"Title\", async ({ page }) => { ... })`");
      return 0;
    }
    const backstop = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs + HARNESS_GRACE_MS);
    });
    const outcome = await Promise.race([Promise.resolve().then(() => mod.default()).then(() => "done", (e) => e), backstop]);
    if (outcome === "timeout") endWith(`flow timed out after ${Math.round(timeoutMs / 1000)}s`);
    else if (outcome !== "done") endWith(errText(outcome));
    else endWith("script finished without a flow-end event (is the default export a flow()?)");
  } finally {
    clearTimeout(timer);
    await Promise.race([host.browser.close().catch(() => {}), new Promise((r) => setTimeout(r, 10_000))]);
  }
  return 0;
}

function axeSource() {
  try {
    return require_("axe-core").source;
  } catch (e) {
    console.error(`qa-assist harness: axe-core not available, no accessibility checks: ${String(e?.message ?? e).split("\n")[0]}`);
    return null;
  }
}

function errText(e) {
  return String(e?.message ?? e).split("\n").slice(0, 6).join("\n").slice(0, 1200);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`qa-assist harness crashed: ${e?.stack ?? e}`);
      process.exit(1);
    },
  );
}
