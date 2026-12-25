// The app under test: health checks, starting, restarting and stopping it, one run at a time, and what a run leaves
// behind when it's interrupted or crashes. Only the last two tests need a browser.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { appHealth, endApp, ensureApp, joinUrl, restartApp, stopApp } from "../src/app.mjs";
import { endGroup, LiveLog, pidAlive, runState } from "../src/live.mjs";
import { playwrightChromium } from "../src/run.mjs";
import { readZip, writeZip } from "../src/scrub.mjs";
import { findBrowser, loadConfig, newRunDir, UsageError, withUrl } from "../src/util.mjs";
import { CLI, makeRepo } from "./helpers.mjs";

const ready = (await playwrightChromium()) || findBrowser({});
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "qagaze-app-"));
const quiet = { log: () => {} };
const SERVER = `import http from "node:http";
const page = (body) => \`<!doctype html><html lang="en"><title>t</title><main><h1>Page</h1>\${body}</main></html>\`;
http.createServer((q, s) => {
  s.setHeader("content-type", "text/html");
  s.end(page(q.url === "/app/" ? '<a href="/app/about">About</a> <a href="/other">Other site</a>' : q.url));
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

const listen = async (server) => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server.address().port;
};
async function freePort() {
  const s = http.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}
async function waitFor(fn, what, ms = 15_000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}
// A new connection each time: while a test waits for a run, the server may close one that is kept open.
const answers = (port) => fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } }).then(() => true, () => false);

/** A folder with the server and an app config for it, for calling app.mjs directly. */
async function appDir(app) {
  const dir = tmp();
  const port = await freePort();
  writeFileSync(path.join(dir, "server.mjs"), SERVER);
  const node = `PORT=${port} "${process.execPath}" server.mjs`;
  const config = { app: { baseUrl: `http://127.0.0.1:${port}`, healthPath: "/", start: node, stop: "", restart: "", logs: "", cwd: ".", startTimeoutSec: 15, ...app?.(node) } };
  return { dir, port, config, log: () => readFileSync(path.join(dir, "app-start.log"), "utf8") };
}

/**
 * A repo whose app is the server above. start(node) makes app.start from the server's command. No real browser: "slow" is one
 * that never gets ready, so a flow stays running; "broken" ends at once, so a flow fails within a second.
 */
async function appRepo({ start = (node) => node, app = {}, browser = "broken" } = {}) {
  const r = makeRepo("qagaze-app-");
  const port = await freePort();
  writeFileSync(path.join(r.repo, "server.mjs"), SERVER);
  const exe = path.join(r.repo, "browser.sh");
  writeFileSync(exe, `#!/bin/sh\n${browser === "slow" ? "exec sleep 60" : "exit 1"}\n`);
  chmodSync(exe, 0o755);
  r.cfg((c) => {
    c.app = { ...c.app, baseUrl: `http://127.0.0.1:${port}`, start: start(`PORT=${port} "${process.execPath}" server.mjs`), startTimeoutSec: 15, ...app };
    c.browser.executablePath = exe;
  });
  const latest = () => path.join(r.qaDir, "reports", readlinkSync(path.join(r.qaDir, "reports", "latest")));
  const read = (name) => (existsSync(path.join(latest(), name)) ? readFileSync(path.join(latest(), name), "utf8") : null);
  return { ...r, port, latest, read, results: () => JSON.parse(read("results.json")), lock: path.join(r.qaDir, "reports", "run.lock"), runs: () => readdirSync(path.join(r.qaDir, "reports", "runs")) };
}
const running = [];
after(() => running.forEach((p) => p.kill())); // a test that failed half-way leaves nothing behind
/** The CLI in the background: { p, out(), done → exit code }. */
function cli(repo, ...args) {
  const p = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: { ...process.env, NO_COLOR: "1", QA_HEADED: "" } });
  running.push(p);
  let out = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (out += d));
  return { p, out: () => out, done: new Promise((r) => p.on("close", (code) => r(code))) };
}

test("joinUrl keeps the base URL's path, once", () => {
  for (const [base, p, want] of [
    ["http://h:3000", "/", "http://h:3000/"],
    ["http://h:3000/", "/health", "http://h:3000/health"],
    ["http://h/app", "/", "http://h/app/"],
    ["http://h/app/", "login?x=1", "http://h/app/login?x=1"],
    ["http://h/app", "/app", "http://h/app"],
    ["http://h/app", "/app/health", "http://h/app/health"],
    ["http://h/app", "/apple", "http://h/app/apple"],
    ["http://h/app", "http://api:4000/health", "http://api:4000/health"],
  ]) assert.equal(joinUrl(base, p), want);
});

test("the health check: every path must answer below 500, under the base path; a 404 is up with a warning", async (t) => {
  const seen = [];
  const server = http.createServer((q, s) => {
    seen.push(q.url);
    s.statusCode = { "/": 502, "/app/": 200, "/app/gone": 404, "/app/in": 302 }[q.url] ?? 500;
    s.end();
  });
  const baseUrl = `http://127.0.0.1:${await listen(server)}/app`;
  t.after(() => server.close());
  assert.deepEqual(await appHealth({ baseUrl, healthPath: "/" }), { up: true, warning: null });
  assert.deepEqual(seen, ["/app/"]);
  assert.match((await appHealth({ baseUrl, healthPath: ["/", "/gone"] })).warning, /\/app\/gone answers 404: right port and healthPath\?/);
  assert.equal((await appHealth({ baseUrl, healthPath: ["/", "/in"] })).up, true);
  const down = await appHealth({ baseUrl, healthPath: ["/", "/broken"] });
  assert.deepEqual([down.up, down.problem], [false, `${baseUrl}/broken (it answers 500)`]);
  const api = `http://127.0.0.1:${await freePort()}/health`;
  assert.deepEqual(await appHealth({ baseUrl, healthPath: ["/", api] }), { up: false, url: api, problem: api });
});

const openssl = spawnSync("openssl", ["version"]).status === 0;
test("an app on https with a self-signed certificate is up", { skip: !openssl && "no openssl" }, async (t) => {
  const dir = tmp();
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem", "-days", "2", "-subj", "/CN=localhost"], { cwd: dir, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const server = https.createServer({ key: readFileSync(path.join(dir, "key.pem")), cert: readFileSync(path.join(dir, "cert.pem")) }, (q, s) => s.end("ok"));
  const baseUrl = `https://127.0.0.1:${await listen(server)}`;
  t.after(() => server.close());
  assert.equal((await appHealth({ baseUrl, healthPath: "/" })).up, true);
});

test("a start command that dies is reported with its exit code and output, and what it left running is stopped", async () => {
  const a = await appDir((node) => ({ start: `${node} & sleep 1; echo "port in use xyz" >&2; exit 7`, healthPath: ["/", "http://127.0.0.1:9/"] }));
  const app = {};
  await assert.rejects(ensureApp(a.config, a.dir, a.dir, { ...quiet, handle: app }), (e) => {
    assert.equal(e.code, 3);
    assert.match(e.message, /^app\.start exited with code 7 after \ds, before http:\/\/127\.0\.0\.1:9\/ answered \(see app-start\.log\)$/);
    assert.match(e.logTail, /port in use xyz/);
    return true;
  });
  assert.equal(await answers(a.port), true, "the background server is up");
  await stopApp(a.config, a.dir, app, quiet.log);
  assert.equal(await answers(a.port), false);
});

test("a start that never gets healthy still runs app.logs, then app.stop", async () => {
  const a = await appDir(() => ({ start: "touch up", logs: "ls up", stop: "rm up", startTimeoutSec: 1 }));
  const app = {};
  await assert.rejects(ensureApp(a.config, a.dir, a.dir, { ...quiet, handle: app }), /app did not become healthy at http:\/\/127\.0\.0\.1:\d+\/ within 1s/);
  await endApp(a.config, a.dir, a.dir, app);
  assert.equal(readFileSync(path.join(a.dir, "app.log"), "utf8"), "up\n", "the logs were saved before app.stop");
  assert.ok(!existsSync(path.join(a.dir, "up")), "app.stop ran");
});

test("app.restart may leave the server in the background: it isn't waited for, and it's stopped at the end", async () => {
  const a = await appDir((node) => ({ start: `echo $$ > pid; exec env ${node}`, restart: `kill $(cat pid); sleep 0.3; ${node} & echo restarted` }));
  const app = await ensureApp(a.config, a.dir, a.dir, quiet);
  const r = await restartApp(a.config, a.dir, a.dir, app, { flowId: "b", ...quiet });
  assert.ok(r.ms < 10_000, `took ${r.ms} ms`);
  assert.match(a.log(), /restarted/);
  await waitFor(() => answers(a.port), "the restarted server");
  await stopApp(a.config, a.dir, app, quiet.log);
  assert.equal(await answers(a.port), false);
});

test("a process that ignores SIGTERM is killed; a group whose first process is gone is still ended", async () => {
  const start = async (cmd) => {
    const p = spawn(cmd, { shell: true, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const pid = Number(await new Promise((r) => p.stdout.once("data", (d) => r(String(d)))));
    return { group: p.pid, pid };
  };
  const stubborn = await start(`"${process.execPath}" -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1e3); console.log(process.pid)'`);
  assert.equal(await endGroup(stubborn.group, 300), false);
  await waitFor(() => !pidAlive(stubborn.pid), "the stubborn process to go");
  const orphan = await start("sleep 60 & echo $!");
  await waitFor(() => !pidAlive(orphan.group), "the shell to exit");
  assert.equal(pidAlive(orphan.pid), true);
  assert.equal(await endGroup(orphan.group), true);
  assert.equal(pidAlive(orphan.pid), false);
});

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]])
  test(`${signal} during a flow: the flow and the app are ended, secrets redacted, the next run can start`, async () => {
    const r = await appRepo({ browser: "slow", start: (node) => `echo "token is s3cret-value"; ${node}` });
    writeFileSync(path.join(r.qaDir, ".env.qa"), "API_TOKEN=s3cret-value\n");
    for (const id of ["a", "b"]) r.flow(id);
    const run = cli(r.repo, signal === "SIGHUP" ? "crawl" : "run");
    const flow = await waitFor(() => existsSync(path.join(r.qaDir, "reports", "latest")) && r.read("flow.pid"), "a running flow");
    // A failed flow writes its trace before it's over, and it's redacted only then.
    const traces = path.join(r.latest(), "traces");
    mkdirSync(traces);
    writeFileSync(path.join(traces, `${JSON.parse(flow).flow}.zip`), "s3cret-value");
    run.p.kill(signal);
    assert.equal(await run.done, code, run.out());
    assert.match(run.out(), new RegExp(`${signal}: ending the run and stopping the app`));
    assert.equal(await answers(r.port), false, "the app is down");
    assert.equal(pidAlive(JSON.parse(flow).pid), false, "the harness is gone");
    assert.doesNotMatch(run.out(), /▶ b|GATE/, "nothing else ran");
    assert.match(r.read("app-start.log"), /token is \[REDACTED\]/);
    assert.deepEqual(readdirSync(traces), []);
    assert.match(r.read("live.md"), /interrupted/);
    assert.ok(!existsSync(r.lock));
    const watch = r.qa("watch", "latest");
    assert.equal(watch.code, 1);
    assert.match(watch.out, /interrupted/);
  });

test("Ctrl-C while the app is starting stops it too", async () => {
  const r = await appRepo({ app: { healthPath: ["/", "http://127.0.0.1:9/"] } });
  const run = cli(r.repo, "crawl");
  await waitFor(() => answers(r.port), "the server");
  run.p.kill("SIGINT");
  assert.equal(await run.done, 130, run.out());
  assert.equal(await answers(r.port), false);
});

test("Ctrl-C while the app restarts: it isn't started again", async () => {
  // The restart's app.stop is over long before the one of the Ctrl-C.
  const r = await appRepo({ app: { stop: "if [ -f once ]; then sleep 2; fi; touch once; sleep 0.5" } });
  r.flow("a", "restart: before");
  const run = cli(r.repo, "run");
  await waitFor(() => run.out().includes("app: running"), "the restart");
  run.p.kill("SIGINT");
  assert.equal(await run.done, 130, run.out());
  assert.equal(run.out().match(/app: starting/g).length, 1, run.out());
  assert.equal(await answers(r.port), false);
});

test("stop --all while the app starts or restarts: no flow runs after it, in a run or a crawl", async () => {
  const stopped = async (r, cmd, at, starts) => {
    const run = cli(r.repo, cmd);
    await waitFor(() => run.out().includes(at), at);
    assert.match(r.qa("stop", "latest", "--all").out, /stopping the run before its next flow/);
    assert.equal(await run.done, 1, run.out());
    assert.match(run.out(), /GATE STOPPED/);
    const { flows, crawl } = r.results();
    assert.deepEqual(flows.map((f) => [f.status, f.error]), flows.map(() => ["skipped", "run stopped (qagaze stop --all)"]));
    assert.equal(crawl, undefined);
    assert.equal(run.out().match(/app: starting/g).length, starts);
  };
  const [crawl, run] = [await appRepo({ start: (node) => `sleep 1; ${node}` }), await appRepo({ app: { restart: "sleep 1" } })];
  for (const id of ["a", "b"]) run.flow(id, "restart: before");
  await Promise.all([stopped(crawl, "crawl", "app: starting", 1), stopped(run, "run", "app: running `sleep 1`", 1)]);
});

test("one run at a time: the second is refused and leaves nothing; a killed run's lock is taken over", async () => {
  const r = await appRepo({ browser: "slow" });
  const first = cli(r.repo, "crawl");
  await waitFor(() => existsSync(path.join(r.qaDir, "reports", "latest")) && r.read("flow.pid"), "a running crawl");
  r.flow("x");
  const refused = r.qa("run");
  assert.equal(refused.code, 2, refused.out);
  assert.ok(refused.out.includes(`a run is already going in this repo: ${r.latest()}`), refused.out);
  assert.match(refused.out, /qagaze watch latest --follow.*qagaze stop latest --all/);
  assert.equal(r.runs().length, 1);
  assert.equal(JSON.parse(readFileSync(r.lock, "utf8")).pid, first.p.pid);
  first.p.kill("SIGTERM");
  await first.done;

  const gone = spawnSync("true").pid; // a pid that is over
  writeFileSync(r.lock, JSON.stringify({ pid: gone, start: "1", app: [] }));
  writeFileSync(path.join(r.repo, "browser.sh"), "#!/bin/sh\nexit 1\n");
  const next = r.qa("run");
  assert.equal(next.code, 1, next.out); // the flow ran (and failed: there's no real browser)
  assert.ok(!existsSync(r.lock));
});

test("runs that find a killed run's lock at the same moment: one of them takes it", { skip: process.platform === "win32" && "posix only" }, async () => {
  const dir = tmp();
  const rounds = 150;
  const gone = JSON.stringify({ pid: spawnSync("true").pid, start: "1", app: [] });
  for (let i = 0; i < rounds; i++) {
    mkdirSync(path.join(dir, String(i)));
    writeFileSync(path.join(dir, String(i), "run.lock"), gone);
  }
  // Six processes go for the same lock in the same millisecond, round after round, and say which ones they got. They end
  // together: one that is gone while another is still at it would itself be a killed run, whose lock is there to take.
  const script = `import { lockRuns } from ${JSON.stringify(new URL("../src/run.mjs", import.meta.url).href)};
for (let i = 0; i < ${rounds}; i++) {
  while (Date.now() < ${Date.now() + 1500} + i * 4);
  await lockRuns(${JSON.stringify(dir)} + "/" + i).then(() => console.log(i), () => {});
}
console.log("done");
process.stdin.resume();`;
  const six = Array.from({ length: 6 }, () => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    const done = new Promise((res) => p.stdout.on("data", (d) => (out += d).endsWith("done\n") && res()).on("close", res));
    return { p, done, got: () => out.split("\n").filter((l) => l && l !== "done") };
  });
  await Promise.all(six.map((x) => x.done));
  for (const { p } of six) p.stdin.end();
  assert.deepEqual(six.flatMap((x) => x.got()).map(Number).sort((a, b) => a - b), Array.from({ length: rounds }, (_, i) => i));
});

test("a run is over once its files are redacted and the next one can start", async () => {
  const r = await appRepo({ app: { logs: 'yes "password is s3cret-value" | head -200000' } });
  writeFileSync(path.join(r.qaDir, ".env.qa"), "API_TOKEN=s3cret-value\n");
  const run = cli(r.repo, "crawl");
  await waitFor(() => existsSync(path.join(r.qaDir, "reports", "latest")) && r.read("results.json"), "the results");
  while (runState(r.latest()) !== "finished") await new Promise((res) => setTimeout(res, 2));
  assert.ok(!existsSync(r.lock), "the lock is released");
  assert.ok(!r.read("app.log").includes("s3cret-value"), "app.log is redacted");
  assert.equal(await run.done, 1);
});

test("two runs with an --env value that is also a secret are compared; an old runtime in qagaze/lib is named once", async (t) => {
  const r = await appRepo();
  const app = spawn(process.execPath, ["server.mjs"], { cwd: r.repo, env: { ...process.env, PORT: String(r.port) } });
  t.after(() => app.kill());
  await waitFor(() => answers(r.port), "the app");
  writeFileSync(path.join(r.qaDir, ".env.qa"), "QA_USER_PASSWORD=guest\n");
  for (const id of ["a", "b"]) r.flow(id); // two: the note comes once, not per flow
  const run = (user) => {
    const { out } = r.qa("run", "--env", `DEMO_USER=${user}`);
    return { out, ...r.results().run };
  };
  const first = run("guest");
  assert.deepEqual([first.env, first.previousRun], [{ DEMO_USER: "[REDACTED]" }, null]);
  assert.doesNotMatch(first.out, /qagaze update/);
  writeFileSync(path.join(r.qaDir, ".qagaze-version"), "0.1.0\n");
  const second = run("guest");
  assert.equal(second.previousRun, first.id);
  assert.equal(second.out.match(/qagaze\/lib is from 0\.1\.0, CLI is .*: run `qagaze update`/g)?.length, 1, second.out);
  assert.equal(run("other").previousRun, null);
});

test("runs that start in the same second get a folder each", () => {
  const dir = tmp();
  const ids = [1, 2, 3].map(() => newRunDir(dir, "abc1234").runId);
  assert.equal(new Set(ids).size, 3, ids.join());
  assert.deepEqual(readdirSync(path.join(dir, "runs")).sort(), [...ids].sort());
});

test("--keep-app returns and leaves the app running; the next run says it didn't start it", async (t) => {
  const r = await appRepo({ start: (node) => `echo $$ > pid; exec env ${node}` });
  r.flow("a");
  t.after(() => process.kill(Number(readFileSync(path.join(r.repo, "pid"), "utf8"))));
  const run = cli(r.repo, "run");
  assert.equal(await run.done, 1, run.out()); // the flow ran and failed: there's no real browser
  assert.equal(await answers(r.port), false, "stopped without --keep-app");
  const kept = cli(r.repo, "run", "--keep-app");
  const code = await Promise.race([kept.done, new Promise((res) => setTimeout(res, 20_000, "hangs").unref())]);
  assert.equal(code, 1, `${code}\n${kept.out()}`);
  assert.equal(await answers(r.port), true);
  const pid = readFileSync(path.join(r.repo, "pid"), "utf8").trim();
  assert.ok(kept.out().includes(`app: left running at http://127.0.0.1:${r.port} (--keep-app); stop it with \`kill -- -${pid}\``), kept.out());
  const reused = r.qa("run");
  assert.doesNotMatch(reused.out, /app: left running/);
  assert.match(reused.out, /app: already up at .*\nwarning: the app was already up; this run didn't start it/);
  assert.equal(r.results().run.appReused, true);
  assert.match(r.read("summary.md"), /App: already up when the run began/);
});

test("an app that was up already: a run that could have started it warns, with the branch it may not be; else it's no news", async (t) => {
  const r = await appRepo();
  const git = (...args) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: r.repo }).status, 0, args.join(" "));
  git("init", "-qb", "feature");
  git("add", "-A");
  git("commit", "-qm", "x");
  r.flow("a");
  const other = spawn(process.execPath, ["server.mjs"], { cwd: r.repo, env: { ...process.env, PORT: String(r.port) } }); // another worktree's app
  t.after(() => other.kill());
  await waitFor(() => answers(r.port), "the other app");
  assert.match(r.qa("run").out, /warning: the app was already up; this run didn't start it, so it may not be the code of feature @ [0-9a-f]{7} \(/);
  for (const name of ["summary.md", "report.html"]) assert.match(r.read(name), /App: already up when the run began; this run didn.{1,5}t start it, so it may not be the code of feature @/, name);
  const quiet = (...args) => {
    const run = r.qa("run", ...args);
    assert.doesNotMatch(run.out, /already up;/, args.join(" "));
    assert.doesNotMatch(r.read("summary.md"), /already up/);
    assert.equal(r.results().run.appReused, undefined);
  };
  quiet("--skip-start");
  quiet("--url", `http://127.0.0.1:${r.port}`);
  r.cfg((c) => void (c.app.start = "")); // the user starts it by hand
  quiet();
});

test("a killed run's app is ended by the next run, and only when the process is that app", async (t) => {
  const r = await appRepo({ browser: "slow" });
  r.flow("a");
  const first = cli(r.repo, "run");
  await waitFor(() => existsSync(path.join(r.qaDir, "reports", "latest")) && r.read("flow.pid"), "a running flow");
  const harness = JSON.parse(r.read("flow.pid")).pid;
  const { app } = JSON.parse(readFileSync(r.lock, "utf8"));
  t.after(() => Promise.all([endGroup(harness), endGroup(app[0].pid)]));
  assert.equal(app.length, 1);
  first.p.kill("SIGKILL");
  await first.done;
  await endGroup(harness);
  assert.equal(await answers(r.port), true, "the app outlives a killed run");
  // What the app and the browser wrote until then was never redacted; the next run does that.
  const killed = r.latest();
  writeFileSync(path.join(r.qaDir, ".env.qa"), "SHOP_PASSWORD=Kestrel-Harbor-Nine-77\n");
  writeFileSync(path.join(killed, "app-start.log"), "seeded with Kestrel-Harbor-Nine-77\n");
  mkdirSync(path.join(killed, "traces"));
  writeFileSync(path.join(killed, "traces", "done.zip"), writeZip([{ name: "trace.trace", data: Buffer.from('{"value":"Kestrel-Harbor-Nine-77"}') }]));
  writeFileSync(path.join(killed, "traces", "a.zip"), "PK cut off, Kestrel-Harbor-Nine-77");
  const lock = readFileSync(r.lock, "utf8");
  writeFileSync(path.join(r.repo, "browser.sh"), "#!/bin/sh\nexit 1\n");

  // The number belongs to another process now: hands off.
  writeFileSync(r.lock, lock.replace(`"start":"${app[0].start}"`, '"start":"1"'));
  const careful = r.qa("run");
  assert.match(careful.out, /scrub: the last run was killed; redacted \d+ secret occurrence\(s\) in \d+ of its file\(s\)/);
  assert.equal(readFileSync(path.join(killed, "app-start.log"), "utf8"), "seeded with [REDACTED]\n");
  assert.equal(readZip(readFileSync(path.join(killed, "traces", "done.zip")))[0].data.toString(), '{"value":"[REDACTED]"}');
  assert.ok(!existsSync(path.join(killed, "traces", "a.zip")), "a trace that can't be read is deleted");
  assert.equal(runState(killed), "interrupted");
  assert.match(careful.out, new RegExp(`warning: the last run was killed .* Process group ${app[0].pid} .* left alone`));
  assert.equal(await answers(r.port), true);

  // --skip-start: the user wants the app that is up.
  writeFileSync(r.lock, lock);
  assert.match(r.qa("run", "--skip-start").out, new RegExp(`left its app running \\(process ${app[0].pid}\\)\n`));
  assert.equal(await answers(r.port), true);

  writeFileSync(r.lock, lock);
  const next = r.qa("run");
  assert.match(next.out, new RegExp(`left its app running \\(process ${app[0].pid}\\): ending it\n`));
  assert.match(next.out, /app: starting/);
  assert.equal(r.results().run.appReused, undefined);
  assert.equal(await answers(r.port), false);
});

test("a full disk: the live files fall behind with one warning, the run goes on", (t) => {
  const dir = tmp();
  const live = new LiveLog(dir, { runId: "x", secrets: [], total: 1 });
  const said = t.mock.method(console, "error", () => {});
  rmSync(dir, { recursive: true });
  live.flowBegin({ id: "a" }, 1);
  live.event({ type: "step-start", index: 1, name: "1. Open" });
  live.interrupted();
  assert.equal(said.mock.callCount(), 1);
  assert.match(said.mock.calls[0].arguments[0], /can't write the live files .*the run goes on/);
});

test("`qagaze run | head`: the run goes on when nobody reads its output", async () => {
  const r = await appRepo();
  r.flow("a");
  const run = cli(r.repo, "run");
  await new Promise((res) => run.p.stdout.once("data", res));
  run.p.stdout.destroy();
  run.p.stderr.destroy();
  assert.equal(await run.done, 1);
  assert.equal(r.results().flows[0].id, "a");
  assert.equal(await answers(r.port), false);
});

test("a failed restart: its flow is an error, later ones are listed as not run, the reason is in the summary", async () => {
  const r = await appRepo({ app: { restart: "echo cannot restart; exit 4" } });
  r.flow("a");
  r.flow("b", "restart: before");
  r.flow("c");
  r.flow("d", "", { built: false });
  const run = r.qa("run");
  assert.equal(run.code, 3, run.out);
  assert.match(run.out, /restart before b: `echo cannot restart; exit 4` exited with code 4 \(see app-start\.log\)\napp-start\.log ends with:\n(.*\n)* {2}cannot restart/);
  const res = r.results();
  assert.deepEqual(res.flows.map((f) => [f.id, f.status]), [["a", "error"], ["b", "error"], ["c", "skipped"], ["d", "skipped"]]);
  assert.match(res.flows[2].error, /^not run: restart before b/);
  assert.equal(res.flows[3].error, "not built");
  assert.equal(res.run.appError, "restart");
  assert.match(r.read("summary.md"), /app did not come back after a restart/);
  assert.equal(await answers(r.port), false);
});

test("an app that doesn't start: the reason is in the summary, and there's nothing to judge", async () => {
  const r = await appRepo({ start: () => "echo no such server; exit 127" });
  r.flow("a");
  for (const cmd of ["run", "crawl"]) {
    const run = r.qa(cmd);
    assert.equal(run.code, 3, run.out);
    assert.doesNotMatch(run.out, /agent: judge/);
    assert.match(run.out, /app\.start exited with code 127 after \ds/);
    assert.match(r.read("summary.md"), /app did not start\n(.*\n)*\| \w+ \| skipped \|.*not run: app\.start exited with code 127/);
    assert.equal(r.results().run.appError, "start");
    assert.match(r.read("live.md"), /\n- (a|crawl): skipped .*not run: app\.start exited with code 127/);
    assert.match(r.read("report.html"), new RegExp(`Mode: standard · http://127\\.0\\.0\\.1:${r.port}`), `${cmd}: the address that was tested`);
    assert.doesNotMatch(r.read("review.md"), /0 pages|depth \?/);
  }
});

test("a crash at the end of a run leaves no app, lock or secret behind", async () => {
  const r = await appRepo({ start: (node) => `mkdir qagaze/reports/latest/results.json; echo "token is s3cret-value"; ${node}` });
  writeFileSync(path.join(r.qaDir, ".env.qa"), "API_TOKEN=s3cret-value\n");
  r.flow("a");
  const run = r.qa("run");
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /EISDIR/);
  assert.match(r.read("app-start.log"), /token is \[REDACTED\]/);
  assert.ok(!existsSync(r.lock));
  assert.equal(await answers(r.port), false);
  assert.match(r.qa("watch", "latest").out, /interrupted/);
});

test("the last run's malformed judgments.json doesn't break the next run", async () => {
  const r = await appRepo();
  r.flow("a");
  assert.equal(r.qa("run").code, 1);
  for (const findings of [{ F1: {} }, [null]]) {
    writeFileSync(path.join(r.latest(), "judgments.json"), JSON.stringify({ findings }));
    const next = r.qa("run");
    assert.equal(next.code, 1, next.out);
    assert.doesNotMatch(next.out, /TypeError/);
    assert.ok(r.read("report.html"));
  }
});

test("wrong values in qa.config.json are usage errors that name the key", () => {
  const dir = tmp();
  const load = (cfg) => {
    writeFileSync(path.join(dir, "qa.config.json"), JSON.stringify(cfg));
    return loadConfig(dir);
  };
  for (const [cfg, key] of [
    [null, /JSON object/], [[], /JSON object/],
    [{ app: "http://localhost" }, /app must be/], [{ app: { start: ["npm", "start"] } }, /app\.start/],
    [{ app: { healthPath: 3 } }, /app\.healthPath/], [{ app: { healthPath: [] } }, /app\.healthPath/], [{ app: { healthPath: "http://" } }, /app\.healthPath/],
    [{ app: { startTimeoutSec: "soon" } }, /app\.startTimeoutSec/],
    [{ maskSelectors: ".secret" }, /maskSelectors must be a list of strings/], [{ ignoreRequests: [3] }, /ignoreRequests/], [{ redactEnv: "X" }, /redactEnv/],
    [{ flowTimeout: "ten minutes" }, /flowTimeout must be a time like 90s, 10m or 1h/], [{ flowTimeout: 600000 }, /flowTimeout/],
  ]) assert.throws(() => load(cfg), (e) => e instanceof UsageError && key.test(e.message), JSON.stringify(cfg));
  assert.deepEqual(load({ app: { healthPath: ["/", "http://localhost:4000/health"] } }).app.healthPath, ["/", "http://localhost:4000/health"]);

  // app.baseUrl only matters to commands that talk to the app, and --url replaces it.
  for (const baseUrl of ["localhost:3000", "", "localhost", 3000]) assert.throws(() => withUrl(load({ app: { baseUrl } })), /app\.baseUrl in qa\.config\.json/);
  assert.equal(withUrl(load({ app: { baseUrl: "" } }), "http://127.0.0.1:9").app.baseUrl, "http://127.0.0.1:9");
  // With --url, a health URL on another origin isn't checked.
  assert.deepEqual(withUrl(load({ app: { healthPath: ["/up", "http://localhost:4000/health"] } }), "https://staging.example.com").app.healthPath, ["/up"]);
  assert.equal(withUrl(load({ app: { healthPath: "http://localhost:4000/health" } }), "https://staging.example.com").app.healthPath, "/");
});

test("a wrong app.cwd or baseUrl stops run and crawl before there's a run dir; doctor and plan say it too", async () => {
  const r = await appRepo({ app: { cwd: "../nope" } });
  r.flow("a", "", { built: false });
  for (const cmd of ["run", "crawl"]) {
    const run = r.qa(cmd);
    assert.equal(run.code, 2, run.out);
    assert.match(run.out, /app\.cwd in qa\.config\.json doesn't exist: \.\.\/nope/);
  }
  assert.match(r.qa("doctor").out, /✗ app\.cwd in qa\.config\.json doesn't exist/);
  r.cfg((c) => void (c.app.baseUrl = "localhost:3000"));
  for (const cmd of ["run", "crawl", "plan"]) assert.equal(r.qa(cmd).code, 2, cmd);
  assert.match(r.qa("doctor").out, /✗ app\.baseUrl in qa\.config\.json "localhost:3000": must be http/);
  assert.ok(!existsSync(path.join(r.qaDir, "reports", "runs")));
});

test("doctor and plan warn when the health path answers 404", async (t) => {
  const r = await appRepo();
  const p = spawn(process.execPath, ["-e", `require("http").createServer((q, s) => { s.statusCode = 404; s.end(); }).listen(${r.port}, "127.0.0.1", () => console.log("up"))`]);
  t.after(() => p.kill());
  await new Promise((res) => p.stdout.once("data", res));
  assert.match(r.qa("doctor").out, /✓ app is up at .*\n! the app is up, but http:\/\/127\.0\.0\.1:\d+\/ answers 404: right port and healthPath\?/);
  const plan = r.qa("plan");
  assert.match(plan.out, /app up\n(.*\n)*! the app is up, but .* answers 404/);
  assert.match(JSON.parse(r.qa("plan", "--json").stdout).appWarning, /404/);
});

test("a crawl of an app under a path starts there and stays there", { skip: !ready && "no Chromium installed", timeout: 60_000 }, async () => {
  const r = await appRepo();
  r.cfg((c) => {
    c.app.baseUrl += "/app";
    c.browser.executablePath = findBrowser({}) ?? "";
    c.checks.a11y = "off";
  });
  const run = r.qa("crawl");
  assert.equal(run.code, 0, run.out);
  const { crawl } = r.results();
  assert.deepEqual(crawl.pages.map((p) => p.url), ["/app/", "/app/about"]);
  assert.deepEqual(crawl.skipped.map((s) => [s.url, s.reason]), [["/other", "outside /app"]]);
});

test("Ctrl-C: the step it cut off isn't reported as failed", { skip: !ready && "no Chromium installed", timeout: 60_000 }, async () => {
  const r = await appRepo();
  r.flow("a", "", { built: false });
  writeFileSync(path.join(r.qaDir, "scripts", "a.flow.mjs"), `import { flow, step, env } from "../lib/qa.mjs";
export default flow("a", async ({ page }) => {
  await step("1. Open home", async () => { await page.goto(env.url("/")); await page.locator("#never").waitFor({ timeout: 50_000 }); });
});
`);
  assert.equal(r.qa("stamp", "a").code, 0);
  r.cfg((c) => void (c.browser.executablePath = findBrowser({}) ?? ""));
  const run = cli(r.repo, "run");
  await waitFor(() => run.out().includes("▶ a") && /Step: .*Open home.* · running/.test(r.read("live.md")), "the step");
  run.p.kill("SIGINT");
  assert.equal(await run.done, 130, run.out());
  assert.doesNotMatch(run.out(), /✗/);
  assert.match(run.out(), /SIGINT: ending the run and stopping the app/);
});
