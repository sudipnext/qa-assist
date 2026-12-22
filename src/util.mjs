// Shared helpers for the qagaze CLI. Node >= 20, no dependencies.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadBudgets } from "./budgets.mjs";
import { DEFAULT_MODE, modeProblem } from "./modes.mjs";

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PKG = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
export const QA_DIR_NAME = "qagaze";
/** The folder's name before QAGaze (the tool was called qa-assist until 0.6): `qagaze update` moves it. */
export const OLD_QA_DIR_NAME = "qa-assist";
export const MIGRATE_HINT = `run \`qagaze update\` to move ${OLD_QA_DIR_NAME}/ to ${QA_DIR_NAME}/`;
/** The version stamp in the QA folder (`.qa-assist-version` before 0.6, still read). */
export const VERSION_FILE = ".qagaze-version";
const OLD_VERSION_FILE = ".qa-assist-version";

export const c = process.stdout.isTTY && !process.env.NO_COLOR
  ? { red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`, dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m` }
  : { red: (s) => s, green: (s) => s, yellow: (s) => s, dim: (s) => s, bold: (s) => s };

export class UsageError extends Error {}

/**
 * Find the QA folder from `start`: <dir>/qagaze in start or a parent, or start inside one. Returns
 * { qaDir, legacy }, legacy when it's a not yet moved qa-assist/ folder; null when there's none.
 */
export function locateQaDir(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    for (const name of [QA_DIR_NAME, OLD_QA_DIR_NAME]) {
      const legacy = name === OLD_QA_DIR_NAME;
      if (existsSync(path.join(dir, "qa.config.json")) && path.basename(dir) === name) return { qaDir: dir, legacy };
      const child = path.join(dir, name);
      if (existsSync(path.join(child, "qa.config.json"))) return { qaDir: child, legacy };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Find <repo>/qagaze from cwd: ./qagaze, cwd itself, or a parent. A repo with only qa-assist/ is refused (exit 2). */
export function findQaDir(start = process.cwd(), { required = true } = {}) {
  const found = locateQaDir(start);
  if (found?.legacy) throw new UsageError(`found ${path.relative(process.cwd(), found.qaDir) || "."}/ (the old name of the QA folder): ${MIGRATE_HINT}`);
  if (found) return found.qaDir;
  if (required) throw new UsageError(`no ${QA_DIR_NAME}/qa.config.json found from ${start}; run \`qagaze init\` in the repo root`);
  return null;
}

/** The CLI version that last wrote the QA folder's runtime files, or null. */
export function readQaVersion(qaDir) {
  for (const f of [VERSION_FILE, OLD_VERSION_FILE]) {
    const p = path.join(qaDir, f);
    if (existsSync(p)) return readFileSync(p, "utf8").trim();
  }
  return null;
}

/** Stamp the QA folder with this CLI's version (dropping the pre-QAGaze stamp file). */
export function writeQaVersion(qaDir, version) {
  writeFileSync(path.join(qaDir, VERSION_FILE), `${version}\n`);
  rmSync(path.join(qaDir, OLD_VERSION_FILE), { force: true });
}

/** A run dir from a path, `latest` or nothing (latest). `marker`: the file a usable run dir has. */
export function resolveRunDir(arg, { marker = "results.json" } = {}) {
  if (arg && arg !== "latest") {
    const p = path.resolve(arg);
    if (!existsSync(path.join(p, marker))) throw new UsageError(`${p} is not a run dir (no ${marker})`);
    return p;
  }
  const qaDir = findQaDir();
  const latest = path.join(qaDir, "reports", "latest");
  let target;
  try {
    target = path.resolve(path.dirname(latest), readlinkSync(latest));
  } catch {
    const txt = latest + ".txt";
    if (existsSync(txt)) target = path.join(qaDir, "reports", "runs", readFileSync(txt, "utf8").trim());
  }
  if (!target || !existsSync(path.join(target, marker))) throw new UsageError("no runs yet (qagaze/reports/latest missing); run `qagaze run` first");
  return target;
}

export function readJson(p, fallback = null) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

export function loadConfig(qaDir) {
  const p = path.join(qaDir, "qa.config.json");
  let raw;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new UsageError(`${p}: ${e.message}`);
  }
  const app = raw.app ?? {};
  const trace = raw.browser?.trace;
  const mode = raw.mode ?? DEFAULT_MODE;
  const disabled = raw.disabled ?? {};
  if (typeof disabled !== "object" || Array.isArray(disabled) || Object.values(disabled).some((v) => typeof v !== "string"))
    throw new UsageError(`${p}: disabled must be { "<flow id>": "<why>" } (qagaze flows --disable <id>)`);
  if (modeProblem(mode)) throw new UsageError(`${p}: ${modeProblem(mode)}`);
  if (trace !== undefined && trace !== "on-failure" && trace !== "off") throw new UsageError(`${p}: browser.trace must be "on-failure" or "off" (got ${JSON.stringify(trace)})`);
  return {
    ...raw,
    // What a QA run may change (modes.mjs): read-only, standard or full.
    mode,
    // Flows a person switched off (qagaze flows --disable, or the dashboard): { id: why }.
    disabled,
    app: {
      baseUrl: app.baseUrl ?? "http://localhost:3000",
      start: app.start ?? "",
      stop: app.stop ?? "",
      restart: app.restart ?? "",
      healthPath: app.healthPath ?? "/",
      startTimeoutSec: app.startTimeoutSec ?? 180,
      logs: app.logs ?? "",
      cwd: app.cwd ?? "..",
    },
    browser: { viewport: { width: 1366, height: 900 }, executablePath: "", headed: false, trace: "on-failure", ...(raw.browser ?? {}) },
    checks: loadChecks(raw.checks, p),
    // Page budgets (console errors, failed requests, LCP, CLS): { name: { max, mode } } for all four.
    budgets: loadBudgets(raw.budgets, p),
    maskSelectors: raw.maskSelectors ?? [],
    flowTimeout: raw.flowTimeout ?? "10m",
    redactEnv: raw.redactEnv ?? [],
    // Failed requests whose URL contains one of these strings are left out of the evidence.
    ignoreRequests: raw.ignoreRequests ?? ["/favicon.ico"],
  };
}

/** axe-core impact levels, lowest first. */
export const A11Y_IMPACTS = ["minor", "moderate", "serious", "critical"];
/** How a check counts: "fail" fails the gate, "warn" only counts and lists, "off" doesn't run it. */
export const CHECK_MODES = ["warn", "fail", "off"];

/**
 * qa.config.json `checks`: automatic checks on every step, beyond the script's assertions.
 *   a11y        "warn" (default) | "fail" | "off": axe-core after each step
 *   a11yImpact  the lowest impact that counts: minor < moderate < serious (default) < critical
 */
export function loadChecks(raw = {}, file = "qa.config.json") {
  const checks = { a11y: "warn", a11yImpact: "serious", ...(raw ?? {}) };
  if (!CHECK_MODES.includes(checks.a11y)) throw new UsageError(`${file}: checks.a11y must be ${CHECK_MODES.join(", ")} (got ${JSON.stringify(checks.a11y)})`);
  if (!A11Y_IMPACTS.includes(checks.a11yImpact)) throw new UsageError(`${file}: checks.a11yImpact must be ${A11Y_IMPACTS.join(", ")} (got ${JSON.stringify(checks.a11yImpact)})`);
  return checks;
}

/** Parse a dotenv file without exporting it. Never log the values. */
export function parseEnvFile(p) {
  const out = {};
  if (!existsSync(p)) return out;
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

export const SECRET_KEY_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|COOKIE|AUTH|CREDENTIAL|PRIVATE|SESSION)/i;

/** Values that must never appear in run artifacts. */
export function secretValues(envFile, config) {
  const vals = new Set();
  for (const [k, v] of Object.entries(envFile)) {
    if (!v || v.length < 4) continue;
    if (SECRET_KEY_RE.test(k) || config.redactEnv.includes(k)) vals.add(v);
  }
  return [...vals].sort((a, b) => b.length - a.length);
}

export function sha12(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function which(cmd) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, cmd);
    try {
      if (statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

export const BROWSER_CANDIDATES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "brave-browser", "microsoft-edge"];
export function findBrowser(config) {
  if (config?.browser?.executablePath) return existsSync(config.browser.executablePath) ? config.browser.executablePath : null;
  for (const b of BROWSER_CANDIDATES) {
    const p = which(b);
    if (p) return p;
  }
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return existsSync(mac) ? mac : null;
}

/**
 * Headed or headless for a run. First match wins:
 * --headless, --headed, QA_HEADED (process env, then .env.qa), qa.config.json browser.headed (default false).
 */
export function resolveHeaded({ args = {}, config, env = process.env, envFile = {} } = {}) {
  if (args.headless) return false;
  if (args.headed) return true;
  const raw = env.QA_HEADED ?? envFile.QA_HEADED;
  if (raw !== undefined && String(raw).trim() !== "") return /^(1|true|yes|on)$/i.test(String(raw).trim());
  return config?.browser?.headed === true;
}

/**
 * Can a headed browser open a window here? Only Linux needs a check: Chrome needs an X display
 * (DISPLAY), and under GNOME/Wayland the Xwayland auth file (XAUTHORITY=/run/user/<uid>/.mutter-Xwaylandauth.*).
 * Returns { ok, env, message, fix }: `env` holds variables to add to the harness env (an auto-detected XAUTHORITY).
 */
export function displayCheck({ platform = process.platform, env = process.env, uid = process.getuid?.() } = {}) {
  if (platform !== "linux") return { ok: true, env: {}, message: `${platform}: no display setup needed` };
  const runtimeDir = env.XDG_RUNTIME_DIR || (uid !== undefined ? `/run/user/${uid}` : null);
  const xauth = env.XAUTHORITY ? null : findXwaylandAuth(runtimeDir);
  const extra = xauth ? { XAUTHORITY: xauth } : {};
  if (!env.DISPLAY) {
    const fix = `set DISPLAY=:0 (your desktop's X display; \`echo $DISPLAY\` in a desktop terminal)${xauth ? ` and XAUTHORITY=${xauth}` : env.XAUTHORITY ? "" : "; on GNOME/Wayland also XAUTHORITY=/run/user/<uid>/.mutter-Xwaylandauth.*"}, in your shell or qagaze/.env.qa, or run headless (--headless, or browser.headed: false)`;
    return { ok: false, env: extra, message: "headed browser but no DISPLAY: Chrome can't open a window", fix };
  }
  return {
    ok: true,
    env: extra,
    message: `display ${env.DISPLAY}${env.XAUTHORITY ? `, XAUTHORITY ${env.XAUTHORITY}` : xauth ? `, XAUTHORITY auto-detected: ${xauth}` : ""}`,
  };
}

function findXwaylandAuth(dir) {
  if (!dir) return null;
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(".mutter-Xwaylandauth."));
  } catch {
    return null;
  }
  const files = names.map((n) => path.join(dir, n)).map((p) => {
    try {
      return { p, t: statSync(p).mtimeMs };
    } catch {
      return null;
    }
  }).filter(Boolean);
  files.sort((a, b) => b.t - a.t);
  return files[0]?.p ?? null;
}

/**
 * `--url <base>`: test the app the user is running somewhere else (their machine, a preview, a
 * staging URL) for this one command, without editing qa.config.json. QAGaze then never starts,
 * stops or restarts anything: app.start, stop, restart and logs are cleared. Returns the config.
 */
export function withUrl(config, url) {
  if (url === undefined) return config;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new UsageError(`--url ${url}: not a URL (e.g. http://localhost:3000 or https://staging.example.com)`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError(`--url ${url}: must be http:// or https://`);
  if (u.username || u.password) throw new UsageError(`--url: no credentials in the URL; sign in inside a flow with .env.qa values`);
  const baseUrl = u.origin + u.pathname.replace(/\/+$/, "");
  return { ...config, app: { ...config.app, baseUrl, start: "", stop: "", restart: "", logs: "" }, urlOverride: baseUrl };
}

export function parseArgs(argv, spec) {
  // spec: { flagName: "bool" | "string" | "list" | "multi" }, positionals collected in _
  // list: comma-separated, repeatable; multi: repeatable, each value kept whole (e.g. --env K=V)
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    const kind = spec[name];
    if (!kind) throw new UsageError(`unknown flag --${name}`);
    if (kind === "bool") out[name] = true;
    else {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      if (kind === "list") out[name] = [...(out[name] ?? []), ...v.split(",").map((s) => s.trim()).filter(Boolean)];
      else if (kind === "multi") out[name] = [...(out[name] ?? []), v];
      else out[name] = v;
    }
  }
  return out;
}

export function rel(from, to) {
  return path.relative(from, to) || ".";
}

export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
