// Shared helpers for the qagaze CLI. Node >= 20, no dependencies.
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadBudgets } from "./budgets.mjs";
import { parseDuration } from "./flows.mjs";
import { DEFAULT_MODE, modeProblem } from "./modes.mjs";
import { PLAIN_WORD } from "./scrub.mjs";

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PKG = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
export const QA_DIR_NAME = "qagaze";
/** The version stamp in the QA folder. */
export const VERSION_FILE = ".qagaze-version";

export const c = process.stdout.isTTY && !process.env.NO_COLOR
  ? { red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`, dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m` }
  : { red: (s) => s, green: (s) => s, yellow: (s) => s, dim: (s) => s, bold: (s) => s };

export class UsageError extends Error {}

const OWNER = "check who owns it: a run in a container or with sudo leaves files that belong to root";
const FULL = "free some space, then run it again";
const FS_HELP = { EACCES: OWNER, EPERM: OWNER, EROFS: "nothing can be written there", ENOSPC: FULL, EDQUOT: FULL };
/** An error for the terminal: one line when a file couldn't be read or written, else the stack trace. */
export function errorText(e) {
  const help = !/^(listen|kill|spawn)/.test(e?.syscall) && FS_HELP[e?.code];
  return help ? c.red(`qagaze: ${e.message} (${help})`) : e?.stack ?? String(e);
}

/** Find <repo>/qagaze from `start`: ./qagaze, `start` itself, or one of their parents. */
export function findQaDir(start = process.cwd(), { required = true } = {}) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (path.basename(dir) === QA_DIR_NAME && existsSync(path.join(dir, "qa.config.json"))) return dir;
    const child = path.join(dir, QA_DIR_NAME);
    if (existsSync(path.join(child, "qa.config.json"))) return child;
    if (dir === path.dirname(dir)) break;
  }
  if (required) throw new UsageError(`no ${QA_DIR_NAME}/qa.config.json found from ${start}; run \`qagaze init\` in the repo root`);
  return null;
}

/** The CLI version that last wrote the QA folder's runtime files, or null. */
export function readQaVersion(qaDir) {
  const p = path.join(qaDir, VERSION_FILE);
  return existsSync(p) ? readFileSync(p, "utf8").trim() : null;
}

/** Is the QA folder from a newer QAGaze than this CLI? A teammate upgraded first: this CLI has to follow, not take the folder back. */
export function newerThanCli(version) {
  const plain = (v) => /^\d+\.\d+\.\d+/.exec(v ?? "")?.[0];
  return !!plain(version) && plain(version).localeCompare(plain(PKG.version), "en", { numeric: true }) > 0;
}

/** What to say when the QA folder's runtime and playbook come from another version than this CLI, or null. */
export function versionProblem(qaDir) {
  const version = readQaVersion(qaDir);
  return version === PKG.version ? null : `qagaze/lib is from ${version ?? "an unknown version"}, CLI is ${PKG.version}: run \`qagaze ${newerThanCli(version) ? "upgrade" : "update"}\``;
}

/** Stamp the QA folder with this CLI's version. */
export function writeQaVersion(qaDir, version) {
  writeFileSync(path.join(qaDir, VERSION_FILE), `${version}\n`);
}

/** A run dir from a path, a run id, `latest` or nothing (latest). `marker`: the file a usable run dir has. */
export function resolveRunDir(arg, { marker = "results.json" } = {}) {
  if (arg && arg !== "latest") {
    let p = path.resolve(arg);
    if (!existsSync(p) && !/[\\/]/.test(arg)) {
      const qa = findQaDir(process.cwd(), { required: false });
      if (qa && existsSync(path.join(qa, "reports", "runs", arg))) p = path.join(qa, "reports", "runs", arg);
    }
    p = followLatest(p);
    if (!existsSync(path.join(p, marker))) throw new UsageError(noMarker(p, marker));
    return p;
  }
  const target = followLatest(path.join(findQaDir(), "reports", "latest"));
  if (!existsSync(target)) throw new UsageError("no runs yet: run `qagaze run` first");
  if (!existsSync(path.join(target, marker))) throw new UsageError(noMarker(target, marker));
  return target;
}

function noMarker(runDir, marker) {
  if (!existsSync(path.join(runDir, "live.jsonl"))) return `${runDir} is not a run dir (no ${marker})`;
  const id = path.basename(runDir);
  const [done] = newestRuns(path.dirname(runDir));
  return `run ${id} has no results.json: it is still going on or was interrupted (\`qagaze watch ${id}\` says which)${done ? `. The last run that has one: ${done.id}` : ""}`;
}

/**
 * The runs in reports/runs that have one of `files`, newest first: [{ id, at }]. By when they started: ids are in local
 * time, and a run may come from a container or machine in another time zone.
 */
export function newestRuns(runsDir, files = ["results.json"]) {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((id) => files.some((f) => existsSync(path.join(runsDir, id, f))))
    .map((id) => ({ id, at: runStart(path.join(runsDir, id)) }))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
}

const starts = new Map(); // a run's start never changes, and the dashboard asks every second
/** When a run started, in ms: its first live event, else what results.json says, else the time in its id. */
function runStart(runDir) {
  if (starts.has(runDir)) return starts.get(runDir);
  const at = firstEvent(path.join(runDir, "live.jsonl")) || Date.parse(readJson(path.join(runDir, "results.json"))?.run?.startedAt);
  if (at) starts.set(runDir, at);
  return at || runIdTime(path.basename(runDir));
}

/** The time a run id starts with (YYYYMMDD-HHMMSS, taken as local), in ms; 0 when it doesn't. */
export function runIdTime(id) {
  const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(id);
  return m ? +new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
}

/** The time of the first line of a live.jsonl ({"t":<ms>,…), which can be long: only its start is read. */
function firstEvent(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(32);
    return Number(/^\{"t":(\d+),/.exec(buf.toString("utf8", 0, readSync(fd, buf)))?.[1]) || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A text file without the byte order mark some Windows editors put first (it would hide the front matter). */
export function readText(p) {
  return readFileSync(p, "utf8").replace(/^\uFEFF/, "");
}

/**
 * The run dir reports/latest points at (latest.txt where links don't work); any other path as it is. The QA
 * folder is found from the run dir's own path, so the link has to go. Only this link: reports/ may be one too.
 */
function followLatest(p) {
  try {
    return path.resolve(path.dirname(p), readlinkSync(p));
  } catch {
    const txt = `${p}.txt`;
    return path.basename(p) === "latest" && existsSync(txt) ? path.join(path.dirname(p), "runs", readFileSync(txt, "utf8").trim()) : p;
  }
}

/** Replace a file people care about in one go: when the write fails (a full disk), the old one is still whole. */
export function writeFileSafe(file, text) {
  const target = existsSync(file) ? realpathSync(file) : file; // a link stays a link
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: existsSync(target) ? statSync(target).mode : undefined });
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function readJson(p, fallback = null) {
  try {
    return JSON.parse(readText(p));
  } catch {
    return fallback;
  }
}

/** Every setting of qa.config.json, with its default. A key that isn't here gets a warning. */
export const CONFIG = {
  cli: "", // how an agent calls QAGaze in this repo
  mode: DEFAULT_MODE, // what a QA run may change (modes.mjs): read-only, standard or full
  disabled: {}, // flows a person switched off (qagaze flows --disable, or the dashboard): { id: why }
  app: {
    baseUrl: "http://localhost:3000",
    start: "",
    stop: "",
    restart: "",
    healthPath: "/", // a path or full URL, or a list of them: all must answer
    startTimeoutSec: 180,
    logs: "",
    cwd: "..",
  },
  browser: { viewport: { width: 1366, height: 900 }, executablePath: "", headed: false, trace: "on-failure" },
  checks: { a11y: "warn", a11yImpact: "serious" }, // loadChecks()
  budgets: {}, // console errors, failed requests, LCP, CLS: { name: { max, mode } }, see budgets.mjs
  maskSelectors: [],
  flowTimeout: "10m",
  redactEnv: [],
  ignoreRequests: ["/favicon.ico"], // failed requests whose URL contains one of these are left out of the evidence
  crawl: { start: "/", depth: 3, maxPages: 50, settleMs: 5000, include: [], exclude: ["(log[-_]?out|sign[-_]?out|delete|remove|destroy)"], timeout: undefined }, // crawlTimeout()
  knowledge: { recallLines: 150, recallLessons: 30, archiveAfterRuns: 10, lessonsMaxLines: 80 }, // knowledgeConfig()
};
/** `defaults` with the values that are set in `raw` (null isn't). */
const over = (defaults, raw) => ({ ...defaults, ...Object.fromEntries(Object.entries(raw ?? {}).filter(([, v]) => v !== null)) });

export function loadConfig(qaDir) {
  const p = path.join(qaDir, "qa.config.json");
  let raw;
  try {
    raw = JSON.parse(readText(p));
  } catch (e) {
    throw new UsageError(`${p}: ${e.message}`);
  }
  if (!isObject(raw)) throw new UsageError(`${p}: must be a JSON object`);
  checkConfig(raw, (what, want, got) => new UsageError(`${p}: ${what} must be ${want} (got ${JSON.stringify(got)})`));
  for (const w of unknownKeys(raw)) if (!warned.has(w)) warned.add(w), console.error(c.yellow(`! qa.config.json: ${w}`));
  const config = over(CONFIG, raw);
  const { mode, disabled } = config;
  if (!isObject(disabled) || Object.values(disabled).some((v) => typeof v !== "string"))
    throw new UsageError(`${p}: disabled must be { "<flow id>": "<why>" } (qagaze flows --disable <id>)`);
  if (modeProblem(mode)) throw new UsageError(`${p}: ${modeProblem(mode)}`);
  const app = over(CONFIG.app, raw.app);
  const browser = over(CONFIG.browser, raw.browser);
  if (!["on-failure", "off"].includes(browser.trace)) throw new UsageError(`${p}: browser.trace must be "on-failure" or "off" (got ${JSON.stringify(browser.trace)})`);
  return {
    ...config,
    app: { ...app, startTimeoutSec: Number(app.startTimeoutSec) },
    browser,
    checks: loadChecks(raw.checks, p),
    budgets: loadBudgets(raw.budgets, p),
  };
}

const warned = new Set(); // said once: the dashboard reads the config again and again
/** "app.starts isn't a setting of QAGaze (did you mean app.start?)" for each key CONFIG doesn't have. "$schema", "//" and the like are notes. */
function unknownKeys(raw) {
  const paths = (o, at = "") => Object.entries(o).flatMap(([k, v]) => [at + k, ...(isObject(v) ? paths(v, `${at}${k}.`) : [])]);
  const known = paths(CONFIG);
  return paths(raw).flatMap((key) => {
    const at = key.slice(0, key.lastIndexOf(".") + 1); // "app."
    const name = key.slice(at.length);
    // The keys of `disabled` and `budgets` are flow ids and names checked elsewhere; those of an unknown key go with it.
    if (known.includes(key) || !/^[a-z]/i.test(name) || !known.some((k) => k.startsWith(at))) return [];
    const near = [...known.filter((k) => k.startsWith(at)), ...known].map((k) => ({ k, far: distance(k.slice(k.lastIndexOf(".") + 1).toLowerCase(), name.toLowerCase()) })).sort((a, b) => a.far - b.far)[0];
    return `${key} isn't a setting of QAGaze${near.far <= 1 + name.length / 5 ? ` (did you mean ${near.k}?)` : ""}`;
  });
}
/** How many letters to add, drop or change to turn one word into the other. */
function distance(a, b) {
  let row = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isStrings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");

/** Wrong values that would otherwise crash or be ignored in the middle of a run. app.baseUrl is checked in withUrl(). */
function checkConfig(raw, wrong) {
  const app = raw.app ?? {};
  if (!isObject(app)) throw wrong("app", 'an object like { "baseUrl": "http://localhost:3000" }', app);
  for (const k of ["start", "stop", "restart", "logs", "cwd"]) if (typeof (app[k] ?? "") !== "string") throw wrong(`app.${k}`, "a string", app[k]);
  const health = [app.healthPath ?? "/"].flat();
  if (!health.length || !health.every((h) => typeof h === "string" && URL.canParse(h, "http://localhost"))) throw wrong("app.healthPath", "a path like /health, or a list of paths and full URLs", app.healthPath);
  if (!(Number(app.startTimeoutSec ?? 180) > 0)) throw wrong("app.startTimeoutSec", "a number of seconds", app.startTimeoutSec);
  for (const k of ["maskSelectors", "ignoreRequests", "redactEnv"]) if (!isStrings(raw[k] ?? [])) throw wrong(k, "a list of strings", raw[k]);
  if (!parseDuration(raw.flowTimeout ?? "10m")) throw wrong("flowTimeout", "a time like 90s, 10m or 1h", raw.flowTimeout);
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
  const checks = over(CONFIG.checks, raw);
  if (!CHECK_MODES.includes(checks.a11y)) throw new UsageError(`${file}: checks.a11y must be ${CHECK_MODES.join(", ")} (got ${JSON.stringify(checks.a11y)})`);
  if (!A11Y_IMPACTS.includes(checks.a11yImpact)) throw new UsageError(`${file}: checks.a11yImpact must be ${A11Y_IMPACTS.join(", ")} (got ${JSON.stringify(checks.a11yImpact)})`);
  return checks;
}

/** Parse a dotenv file without exporting it. Never log the values. */
export function parseEnvFile(p) {
  const out = {};
  if (!existsSync(p)) return out;
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim();
    const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(v);
    // Unquoted: a # starts a comment at the start or after a space (abc#1 is a value, `KEY=  # todo` is empty).
    out[m[1]] = quoted ? quoted[2] : v.replace(/(^|\s+)#.*$/, "");
  }
  return out;
}

// Not AUTHOR (but AUTHORIZATION) or PASSENGER.
export const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASS(?!ENGER)|COOKIE|AUTH(?!OR(?!I[SZ]))|CREDENTIAL|PRIVATE|SESSION/i;

/**
 * A setting rather than a secret: a switch, an app's address (NEXTAUTH_URL=http://localhost:3000), or an ordinary
 * word or port under a name that only says AUTH, SESSION, COOKIE or PRIVATE (SESSION_DRIVER=redis, AUTH_PORT=4000).
 */
function isSetting(name, v) {
  if (/^(true|false|null|none|auto)$/i.test(v) || /^https?:\/\/[^/?#@]+\/?$/i.test(v)) return true;
  return !/KEY|TOKEN|SECRET|PASS|CREDENTIAL/i.test(name) && PLAIN_WORD.test(v) && !/^\d{6}/.test(v);
}

/**
 * Values that must never appear in run artifacts: the secrets in .env.qa, and in the shell's `env` (CI has no
 * .env.qa) the ones a flow names in `requires` or its script, plus anything called a password or a token. Not
 * every shell name that matches SECRET_KEY_RE: a desktop has XDG_SESSION_TYPE and the like.
 */
export function secretValues(envFile, config, { env = {}, flows = [] } = {}) {
  const used = new Set(flows.flatMap((f) => [...f.requires, ...((f.script && readFileSync(f.script, "utf8").match(/\w+/g)) || [])]));
  const obvious = (k, v) => /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY/i.test(k) && v.length >= 8;
  const shell = Object.entries(env).filter(([k, v]) => config.redactEnv.includes(k) || (SECRET_KEY_RE.test(k) && (obvious(k, v) || used.has(k))));
  const vals = new Set();
  for (const [k, v] of [...Object.entries(envFile), ...shell]) {
    if (!v || v.length < 4) continue;
    if (config.redactEnv.includes(k) ? !/^(true|false|null)$/i.test(v) : SECRET_KEY_RE.test(k) && !isSetting(k, v)) vals.add(v);
  }
  return [...vals].sort((a, b) => b.length - a.length);
}

/**
 * What this crawl says about a linked file, which has no step of its own: true when it's there or leads to another page or
 * site, false when that is the app's "not found" page, null when the crawl can't tell.
 */
export function fileWorks(crawl, url) {
  if (crawl?.files?.some((x) => x.url === url)) return true;
  const [, to] = /^redirects to (.*)/.exec(crawl?.skipped?.find((x) => x.url === url)?.reason) ?? [];
  return to ? !crawl.pages.some((p) => (p.url === to || p.redirectedTo === to) && (p.notFound || p.status >= 400)) : null;
}

export function sha12(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function git(args, cwd) {
  try {
    // The default buffer is 1 MB: a branch with thousands of changed files prints more.
    return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).trim();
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
 * The config for a command that talks to the app, with a usable app.baseUrl. `--url <base>`: test the app the user is running
 * somewhere else (their machine, a preview, a staging URL) for this one command, without editing qa.config.json. QAGaze then
 * never starts, stops or restarts anything: app.start, stop, restart and logs are cleared. Returns the config.
 */
export function withUrl(config, url) {
  if (url === undefined) {
    parseBaseUrl("app.baseUrl in qa.config.json", config.app.baseUrl);
    return config;
  }
  const u = parseBaseUrl("--url", url);
  const baseUrl = u.origin + u.pathname.replace(/\/+$/, "");
  // A health URL on another origin (a local API) says nothing about the app at this URL.
  const health = [config.app.healthPath ?? "/"].flat().filter((p) => new URL(p, u).origin === u.origin);
  return { ...config, app: { ...config.app, baseUrl, healthPath: health.length ? health : "/", start: "", stop: "", restart: "", logs: "" }, urlOverride: baseUrl };
}

function parseBaseUrl(name, url) {
  if (!URL.canParse(url)) throw new UsageError(`${name} ${JSON.stringify(url)}: not a URL (e.g. http://localhost:3000 or https://staging.example.com)`);
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError(`${name} ${JSON.stringify(url)}: must be http:// or https://`);
  if (u.username || u.password) throw new UsageError(`${name}: no credentials in the URL; sign in inside a flow with .env.qa values`);
  return u;
}

/** Flags that pick flows: an empty value (`--only "$IDS"` with IDS unset) must not mean "all of them". */
const PICKS_FLOWS = new Set(["only", "tag", "disable", "enable"]);

export function parseArgs(argv, spec, { max = 0, hint } = {}) {
  // spec: { flagName: "bool" | "string" | "list" | "multi" }, positionals collected in _
  // list: comma-separated, repeatable; multi: repeatable, each value kept whole (e.g. --env K=V)
  // max: how many positionals the command takes; hint: (extra ones) => what the user probably meant
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") {
      out.help = true;
      continue;
    }
    if (!a.startsWith("--")) {
      if (a.startsWith("-")) throw new UsageError(`unknown flag ${a}`);
      out._.push(a);
      continue;
    }
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    const kind = Object.hasOwn(spec, name) && spec[name];
    if (!kind) throw new UsageError(`unknown flag --${name}`);
    if (kind === "bool") {
      if (inline !== undefined && inline !== "true" && inline !== "false") throw new UsageError(`--${name}=${inline}: it takes no value (or =true, =false)`);
      out[name] = inline !== "false";
    } else {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      if (kind === "list") {
        out[name] = [...(out[name] ?? []), ...v.split(",").map((s) => s.trim()).filter(Boolean)];
        if (!out[name].length && PICKS_FLOWS.has(name)) throw new UsageError(`--${name} is empty`);
      } else if (kind === "multi") out[name] = [...(out[name] ?? []), v];
      else out[name] = v;
    }
  }
  const extra = out._.slice(max);
  if (extra.length && !out.help) throw new UsageError(`unexpected argument: ${extra.join(" ")}${hint ? ` (${hint(extra)})` : ""}`);
  return out;
}

/** A Playwright error on one line: its first line, then what it was looking at, expected and got (or what was in the way). */
export function shortError(s, n = 240) {
  const [first, ...rest] = String(s ?? "").split("\n");
  const more = rest
    .map((l) => l.trim().replace(/^- /, "").replace(/\s+/g, " "))
    .filter((l) => /^(Locator|Expected[^:]*|Received[^:]*|Error):|^waiting for (?!element to be)|intercepts pointer events|element is not /.test(l));
  // A list or a text of several lines comes as a diff: say what is only on one side.
  const from = rest.findIndex((l) => /^- Expected +- +\d+$/.test(l));
  if (from >= 0) {
    const diff = rest.slice(from + 2);
    const end = diff.findIndex((l) => !/^[-+@ ]/.test(l));
    for (const [side, mark] of [["Expected", "-"], ["Received", "+"]]) {
      const only = diff.slice(0, end < 0 ? undefined : end).filter((l) => l[0] === mark).map((l) => l.slice(1).trim());
      if (only.length) more.push(`${side}: ${only.join(" ")}`);
    }
  }
  // Each part gets an equal share of the room, so a long locator can't push out what was received.
  const room = Math.max(20, Math.floor((n - first.length) / (more.length || 1)) - 3);
  return [first, ...more.map((l) => (l.length > room ? `${l.slice(0, room - 1)}…` : l))].join(" · ").slice(0, n);
}

/** A console message for the reports. Chrome's "Failed to load resource" doesn't say which one: add its address. */
export function consoleText(m) {
  return m.url && /^Failed to load resource/.test(m.text) ? `${m.text} (${m.url.replace(/\?.*$/, "")})` : m.text;
}

/** A path or an id for a command QAGaze prints, quoted when a shell would split or change it. */
export const shq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replaceAll("'", `'\\''`)}'`);

export function rel(from, to) {
  return path.relative(from, to) || ".";
}

/** Make reports/runs/<stamp>-<sha>, with -2, -3… when another run started in the same second. */
export function newRunDir(reportsDir, sha) {
  const runs = path.join(reportsDir, "runs");
  mkdirSync(runs, { recursive: true });
  const base = `${stamp()}-${sha ?? "nogit"}`;
  for (let n = 1; ; n++) {
    const runId = n === 1 ? base : `${base}-${n}`;
    try {
      mkdirSync(path.join(runs, runId));
    } catch (e) {
      if (e.code === "EEXIST") continue;
      throw e;
    }
    return { runId, runDir: path.join(runs, runId) };
  }
}

export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
