#!/usr/bin/env node
// qagaze Playwright harness: runs one flow script.
//
//   node src/harness.mjs <script path>
//
// Env in (set by the runner): QA_RUN_DIR, QA_FLOW_ID, QA_BASE_URL, QA_HEADED, QA_BROWSER_PATH,
// QA_VIEWPORT_WIDTH / QA_VIEWPORT_HEIGHT, QA_FAIL_FAST, QA_MASK_SELECTORS, QA_EXPECT_TIMEOUT,
// QA_FLOW_TIMEOUT, QA_TRACE (on-failure | off), QA_A11Y (warn | fail | off), QA_A11Y_IMPACT, QA_REDACT
// (the secret values, as JSON), plus the .env.qa values.
//
// Launches Chromium, puts { browser, expect, ... } on globalThis.__qaHost (the runtime, lib/qa.mjs,
// imports nothing from Playwright: user repos have no node_modules), imports the script and runs
// its default export. Events go to stdout as `QA_EVENT {json}` lines. Exit 0 whatever the flow did
// (the runner judges from the events); non-zero only when the harness itself can't work.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";
import { parseDuration } from "./flows.mjs";
import { scrubText } from "./scrub.mjs";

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
  const secrets = JSON.parse(E.QA_REDACT || "[]");
  delete E.QA_REDACT; // nothing for the script, or for what it starts
  let setLimit = () => {};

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
    /** For file names: the runner redacts the events and files, not the paths in them. */
    redact: (text) => scrubText(text, secrets).text,
    emit(type, data = {}) {
      if (type === "flow-end") host.flowEnded = true;
      if (type === "flow-start" && data.timeoutMs) setLimit(data.timeoutMs); // the flow's own `timeout` option
      // On a line of its own, also after a script's process.stdout.write(".").
      process.stdout.write("\nQA_EVENT " + JSON.stringify({ type, flow: flowId, seq: seq++, vu: 1, iter: 0, t: Date.now(), ...data }) + "\n");
    },
  };
  const endWith = (error) => {
    if (!host.flowEnded) host.emit("flow-end", { title: flowId, status: "failed", error, ms: Date.now() - started });
  };

  // Outside the flow's own promise (a page.on() handler, a timer), an error ends Node. Say which it was.
  process.on("uncaughtException", (e) => {
    console.error(e?.stack ?? e);
    const line = /^\d+/.exec(String(e?.stack).split(`${scriptPath}:`)[1])?.[0];
    endWith(`uncaught error: ${line ? `${shown(scriptPath, scriptPath)}:${line}: ` : ""}${errText(e)}`);
    process.stdout.write("", () => process.exit(1));
  });

  const headed = /^(1|true|yes)$/i.test(E.QA_HEADED || "");
  try {
    host.browser = await chromium.launch({ headless: !headed, ...(E.QA_BROWSER_PATH ? { executablePath: E.QA_BROWSER_PATH } : {}) });
  } catch (e) {
    console.error(`qagaze harness: could not launch Chromium: ${String(e?.message ?? e).split("\n")[0]}`);
    console.error(`Install it with \`npx -y playwright@${require_("playwright-core/package.json").version} install chromium\`, or set browser.executablePath in qa.config.json.`);
    return 3;
  }
  globalThis.__qaHost = host;

  let timer;
  try {
    let mod;
    try {
      mod = await import(pathToFileURL(scriptPath).href);
    } catch (e) {
      endWith(`script failed to load: ${whereFrom(e, scriptPath)}${errText(e)}`);
      return 0;
    }
    if (typeof mod.default !== "function") {
      endWith("script has no default export: use `export default flow(\"Title\", async ({ page }) => { ... })`");
      return 0;
    }
    const backstop = new Promise((resolve) => {
      setLimit = (ms) => {
        clearTimeout(timer);
        timer = setTimeout(() => resolve(new Error(`flow timed out after ${Math.round(ms / 1000)}s`)), ms + HARNESS_GRACE_MS);
      };
      setLimit(timeoutMs);
    });
    const outcome = await Promise.race([Promise.resolve().then(() => mod.default()).then(() => "done", (e) => e), backstop]);
    if (outcome !== "done") endWith(errText(outcome));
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
    console.error(`qagaze harness: axe-core not available, no accessibility checks: ${String(e?.message ?? e).split("\n")[0]}`);
    return null;
  }
}

const errText = (e) => String(e?.message ?? e).split("\n").slice(0, 20).join("\n").slice(0, 2000);

/**
 * "scripts/login.flow.mjs:42: " for a script that couldn't be loaded, "" when nothing says where. import() keeps the place of a
 * syntax error to itself; a second Node prints it, also one in a file the script imports, and stops there: nothing has run yet.
 */
function whereFrom(e, script) {
  const place = (text) => [...String(text).matchAll(/(file:\/\/\S+?):(\d+)/g)].find((m) => m[1] !== import.meta.url);
  const at = place(e?.stack) ?? (e instanceof SyntaxError ? place(spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 10_000 }).stderr) : null);
  return at ? `${shown(fileURLToPath(at[1]), script)}:${at[2]}: ` : "";
}
/** "scripts/login.flow.mjs": a file as seen from the QA folder. */
const shown = (file, script) => path.relative(path.resolve(script, "../.."), file);

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    // exit() drops what the runner hasn't read yet, flow-end included: write everything first.
    (code) => process.stdout.write("", () => process.exit(code)),
    (e) => {
      console.error(`qagaze harness crashed: ${e?.stack ?? e}`);
      process.exit(1);
    },
  );
}
