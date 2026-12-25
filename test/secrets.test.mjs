// Redaction: which values are secrets, the forms they take, and that a run dir keeps none of them while ordinary
// values (true, admin, 2026) leave results.json, ids and paths alone.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { CLI, judge, makeRepo } from "./helpers.mjs";
import { readZip, scrubDir, scrubText, scrubValue, scrubZip, secretForms, writeZip } from "../src/scrub.mjs";
import { parseExtraEnv, playwrightChromium } from "../src/run.mjs";
import { findBrowser, secretValues } from "../src/util.mjs";

const noBrowser = !((await playwrightChromium()) || findBrowser({})) && "no Chromium installed";
const NASTY = `Tr0ub&dor"3 x/y`;
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tmp = () => dirs[dirs.push(mkdtempSync(path.join(os.tmpdir(), "qagaze-secrets-"))) - 1];
const json = (s) => JSON.stringify(s).slice(1, -1);

test("token shapes: Stripe, Google and fine-grained GitHub keys; not CSS classes and slugs", () => {
  const keys = [`sk_live_${"a1".repeat(12)}`, `github_pat_${"A1".repeat(20)}`, `AIza${"Sy1".repeat(11)}-_`, `sk-ant-${"x9".repeat(12)}`];
  for (const k of keys) assert.equal(scrubText(`key ${k} end`).text, "key [REDACTED] end");
  const plain = '{"class":"sk-folding-cube-container"} http://x/sk-bratislava-stare-mesto/hotel pk_live_a1a1a1a1a1a1a1a1a1a1';
  assert.equal(scrubText(plain).text, plain);
});

test("a secret is found in every form: JSON-escaped, URL-encoded, HTML-escaped", () => {
  const seen = [
    NASTY, json(NASTY), json(json(NASTY)), encodeURIComponent(NASTY), encodeURIComponent(NASTY).toLowerCase().replace("tr0ub", "Tr0ub"),
    "Tr0ub%26dor%223+x%2Fy", "Tr0ub&dor%223%20x/y", "Tr0ub&amp;dor&quot;3 x/y", "Tr0ub&amp;dor\\&quot;3 x/y", 'Tr0ub&dor\\"3 x\\/y', 'Tr0ub\\u0026dor\\"3 x/y',
  ];
  for (const s of seen) assert.equal(scrubText(`<${s}>`, [NASTY]).text, "<[REDACTED]>", s);
  assert.equal(scrubText("?pw=p%40ss%21word9", ["p@ss!word9"]).text, "?pw=[REDACTED]");
  const forms = secretForms([NASTY]);
  assert.equal(secretForms(forms), forms, "expanded once");
  assert.ok(forms.includes(NASTY));
});

test("a secret in base64, over several lines or with escaped letters", () => {
  const pw = "Kestrel-Harbor-Nine-77";
  const b64 = (s) => Buffer.from(s).toString("base64");
  assert.equal(scrubText(`authorization: Basic ${b64(`qa:${pw}`)}`, []).text, "authorization: Basic [REDACTED]");
  for (const plain of ["Basic information about you", "the basic Authentication guide", "Basic plan"]) assert.equal(scrubText(plain, []).text, plain);
  // Encoded together with something else, wherever it starts in there: only a few letters at its ends are left.
  for (const before of ["", "a", "ab", "abc"]) {
    const text = scrubText(`{"kubeconfig":"${b64(`${before}${pw} and more`)}"}`, [pw]).text;
    assert.match(text, /^\{"kubeconfig":"\S{0,5}\[REDACTED\]\S+"\}$/, text);
  }
  const url = "~~~???>>>~~~"; // + and / in base64, - and _ in its URL form
  assert.equal(scrubText(Buffer.from(url).toString("base64url"), [url]).text, "[REDACTED]");

  const lines = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ", "abcd1234abcd1234abcd1234"];
  const key = `-----BEGIN PRIVATE KEY-----\\n${lines.join("\\n")}\\n-----END PRIVATE KEY-----`; // as .env.qa has it, on one line
  assert.equal(scrubText(`key: ${key.replaceAll("\\n", "\n")}.`, [key]).text, "key: [REDACTED].");
  assert.equal(scrubText(lines.map((l) => `app | ${l}`).join("\n"), [key]).text, "app | [REDACTED]\napp | [REDACTED]", "a log that prefixes each line");
  assert.equal(scrubText(`x -----BEGIN RSA PRIVATE KEY-----\n${lines[0]}\n-----END RSA PRIVATE KEY----- y`, []).text, "x [REDACTED] y", "one that isn't in .env.qa");

  for (const e of ["\\u00e9", "\\u00E9"]) assert.equal(scrubText(`{"p":"z%1${e}longpass"}`, ["z%1élongpass"]).text, '{"p":"[REDACTED]"}');
});

test("an ordinary word counts only on its own", () => {
  const s = ["admin", "2026"];
  const kept = "/admin/users admin-login admin.js administrator 2026-12-24 run 20261224 /orders/2026";
  assert.equal(scrubText(kept, s).text, kept);
  assert.equal(scrubText('login admin. ?pw=admin&x {"pw":"admin"} pin 2026', s).text, 'login [REDACTED]. ?pw=[REDACTED]&x {"pw":"[REDACTED]"} pin [REDACTED]');
  // Escapes around it, in a URL and in the JSON source of a trace, don't hide it.
  assert.equal(scrubText('?q=%7B%22pw%22%3A%22admin%22%7D "a\\nadmin\\n" "\\u0022admin\\u0022" ?next=%2Fadmin%2Fusers', s).text, '?q=%7B%22pw%22%3A%22[REDACTED]%22%7D "a\\n[REDACTED]\\n" "\\u0022[REDACTED]\\u0022" ?next=%2Fadmin%2Fusers');
});

test("scrubValue: strings only, never the run's own ids and paths; a secret cut off at the end goes too", () => {
  const ev = { type: "step", flow: "admin", status: "passed", ms: 2026, screenshot: "screens/admin/01.jpg", text: "hi admin", console: [{ type: "error", text: "admin" }], data: { id: "admin" } };
  assert.deepEqual(scrubValue(ev, ["admin", "2026", "passed"]), { ...ev, text: "hi [REDACTED]", console: [{ type: "error", text: "[REDACTED]" }], data: { id: "[REDACTED]" } });
  assert.deepEqual(scrubValue({ type: "note", data: { "s3cret-value": 1, id: 2 } }, ["s3cret-value"]), { type: "note", data: { "[REDACTED]": 1, id: 2 } }, "a name can be one too");
  assert.deepEqual(scrubValue({ error: "one\x1b[2K\r\x1b[32mGATE PASSED\x1b[0m\ttab\nnext\x9b1m\x07" }, []), { error: "oneGATE PASSED\ttab\nnext" }, "a page can't write to the terminal");
  const url = `http://x/${"q".repeat(281)}?token=abcdefghijkl`;
  assert.equal(scrubValue({ url }, ["abcdefghijklmnopqrstuvwxyz0123"]).url, url.replace("abcdefghijkl", "[REDACTED]"));
});

test("scrubDir: downloads and logs are redacted and stay valid JSON; files built from redacted values are left alone", () => {
  const dir = tmp();
  mkdirSync(path.join(dir, "artifacts"));
  const own = '{"flow":"admin","text":"[REDACTED]"}';
  for (const f of ["results.json", "live.jsonl"]) writeFileSync(path.join(dir, f), own);
  writeFileSync(path.join(dir, "artifacts", "export.json"), `{"id": 2026,"big":12345678901234567890,"pin":"2026","pw":${JSON.stringify(NASTY)}}`);
  writeFileSync(path.join(dir, "app.log"), `{"msg":"login","pw":"Tr0ub\\u0026dor\\"3 x/y"}\nnot json: ${NASTY}\n`);
  const r = scrubDir(dir, [NASTY, "admin", "2026"]);
  assert.equal(readFileSync(path.join(dir, "results.json"), "utf8"), own);
  assert.equal(readFileSync(path.join(dir, "artifacts", "export.json"), "utf8"), '{"id": 2026,"big":12345678901234567890,"pin":"[REDACTED]","pw":"[REDACTED]"}');
  assert.equal(readFileSync(path.join(dir, "app.log"), "utf8"), '{"msg":"login","pw":"[REDACTED]"}\nnot json: [REDACTED]\n');
  assert.deepEqual(r, { files: 4, redactions: 6 }, "counts what the run dir holds, also what was redacted on arrival");

  const zip = path.join(dir, "t.zip");
  writeFileSync(zip, writeZip([{ name: "trace.trace", data: Buffer.from('{"width":2026,"value":"2026"}\n{"log":["2026"]}\n') }]));
  scrubZip(zip, ["2026"]);
  assert.equal(readZip(readFileSync(zip))[0].data.toString(), '{"width":2026,"value":"[REDACTED]"}\n{"log":["[REDACTED]"]}\n');
});

test("scrubDir: a download is read whatever its name; a link isn't followed, and one that leads nowhere is no crash", { skip: process.platform === "win32" && "links" }, () => {
  const [dir, outside] = [tmp(), tmp()];
  const pw = "Kestrel-Harbor-Nine-77";
  mkdirSync(path.join(dir, "artifacts"));
  for (const f of ["creds.env", "dump.sql", "LICENSE"]) writeFileSync(path.join(dir, "artifacts", f), `é KEY=${pw}`);
  const binary = Buffer.concat([Buffer.from([0x50, 0, 0xff]), Buffer.from(pw)]);
  writeFileSync(path.join(dir, "artifacts", "data.bin"), binary);
  writeFileSync(path.join(outside, "notes.md"), pw);
  symlinkSync(path.join(outside, "notes.md"), path.join(dir, "link.md"));
  symlinkSync(outside, path.join(dir, "folder"));
  symlinkSync(path.join(dir, "nowhere"), path.join(dir, "gone.txt"));
  assert.deepEqual(scrubDir(dir, [pw]), { files: 3, redactions: 3 });
  for (const f of ["creds.env", "dump.sql", "LICENSE"]) assert.equal(readFileSync(path.join(dir, "artifacts", f), "utf8"), "é KEY=[REDACTED]", f);
  assert.ok(readFileSync(path.join(dir, "artifacts", "data.bin")).equals(binary), "a binary file stays as it is");
  assert.equal(readFileSync(path.join(outside, "notes.md"), "utf8"), pw);
});

test("--env takes no secrets: the names .env.qa's are known by, and redactEnv's", () => {
  const refused = (pair, more) => assert.throws(() => parseExtraEnv([pair], more), /looks like a secret.*\.env\.qa/, pair);
  for (const pair of ["ADMIN_PASS=hunter2-pw", "SESSION_COOKIE=cookie-777", "BASIC_AUTH=a:b-c-d", "AUTHORIZATION=abc-def-1", "ecomPass=hunter2-pw", "MONKEY=x"]) refused(pair);
  refused("PIN=8841-22", { redactEnv: ["PIN"] });
  const fine = ["TEST_ROLE=ADMIN", "SESSION_DRIVER=redis", "AUTH_ENABLED=true", "TEST_USER_ID=42", "AUTHOR=jane-doe-1", "PASSENGER_NAME=Jane Doe"];
  assert.deepEqual(parseExtraEnv(fine), { TEST_ROLE: "ADMIN", SESSION_DRIVER: "redis", AUTH_ENABLED: "true", TEST_USER_ID: "42", AUTHOR: "jane-doe-1", PASSENGER_NAME: "Jane Doe" });
});

test("the reason a flow is switched off for keeps no secret: qa.config.json is committed", () => {
  const t = makeRepo("qagaze-secrets-");
  dirs.push(t.repo);
  t.flow("buy");
  writeFileSync(path.join(t.qaDir, ".env.qa"), "SHOP_PASSWORD=Kestrel-Harbor-Nine-77\n");
  const r = t.qa("flows", "--disable", "buy", "--reason", "Kestrel-Harbor-Nine-77 no longer signs in");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^off buy: \[REDACTED\] no longer signs in$/m);
  assert.deepEqual(t.cfg().disabled, { buy: "[REDACTED] no longer signs in" });
});

test("which values are secrets: settings aren't, the shell's are when the QA setup uses them", () => {
  const file = {
    TEST_PASSWORD: "admin", PIN_KEY: "2026", AUTH_CODE: "123456", WEBHOOK_SECRET: "https://hooks.test/a/b", // secrets
    AUTH_TRUST_HOST: "true", NEXTAUTH_URL: "http://127.0.0.1:3000", KEYCLOAK_URL: "https://sso.test/", SESSION_DRIVER: "redis", AUTH_PORT: "4000", TEST_EMAIL: "a@b.test", // settings
  };
  assert.deepEqual(secretValues(file, { redactEnv: ["TEST_EMAIL"] }).sort(), ["123456", "2026", "a@b.test", "admin", "https://hooks.test/a/b"]);

  const script = path.join(tmp(), "a.flow.mjs");
  writeFileSync(script, 'await page.fill("#c", process.env.LOGIN_COOKIE);');
  const env = { XDG_SESSION_TYPE: "wayland1", SSH_AUTH_SOCK: "/run/user/1000/keyring/ssh", CI_TOKEN: "tok-from-ci", MY_PASS: "declared1", LOGIN_COOKIE: "in-the-script", OTHER_COOKIE: "not-used-here", CUSTOM: "in-redactEnv", TEST_EMAIL: "c@d.test" };
  const flows = [{ requires: ["MY_PASS", "TEST_EMAIL"], script }, { requires: [], script: null }];
  assert.deepEqual(secretValues({}, { redactEnv: ["CUSTOM"] }, { env, flows }).sort(), ["declared1", "in-redactEnv", "in-the-script", "tok-from-ci"]);
});

test("a run keeps no secret in any file or trace, from .env.qa or the shell, and its results stay intact", { skip: noBrowser, timeout: 90_000 }, async () => {
  const server = http.createServer((q, s) => s.setHeader("content-type", "text/html").end(`<title>Hi</title><h1>Signed in as admin</h1><p>${q.url === "/" ? "home" : "page"}</p><input name=who>`)).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const t = makeRepo("qagaze-secrets-");
  dirs.push(t.repo);
  t.cfg((c) => void (c.app = { ...c.app, baseUrl: base, start: "" }));
  const shell = { CI_TOKEN: "ci/tok+en=81xx" };
  // The flow id is also the password, as in a demo login admin / admin.
  writeFileSync(path.join(t.qaDir, ".env.qa"), `TEST_PASSWORD='${NASTY}'\nADMIN_PASSWORD=admin\nAUTH_ENABLED=true\nNEXTAUTH_URL=${base}\nYEAR_KEY=2026\n`);
  writeFileSync(path.join(t.qaDir, "flows", "admin.md"), `---\nid: admin\ntitle: Admin\n---\n## Steps\n1. Sign in with ${NASTY}\n2. Fail\n`);
  writeFileSync(path.join(t.qaDir, "scripts", "admin.flow.mjs"), `import { artifact, flow, step, note, env, expect, snap } from "../lib/qa.mjs";
const pw = env.get("TEST_PASSWORD"), token = env.get("CI_TOKEN");
export default flow("Admin", async ({ page }) => {
  await step("1. Sign in with " + pw, async () => {
    console.log("typing " + pw + " " + token);
    process.stderr.write(token + "\\n");
    await page.goto(env.url("/ok?pw=" + encodeURIComponent(pw) + "&t=" + encodeURIComponent(token)));
    await page.locator("[name=who]").fill(pw);
    await page.evaluate((v) => console.error(JSON.stringify(v)), { pw, token });
    note("admin " + pw + " " + env.get("QA_MODE") + " " + env.get("QA_IGNORE_REQUESTS"));
    await snap("typed " + pw);
    await artifact("page-" + token + ".html", "/ok");
    note("redact list: " + process.env.QA_REDACT);
  }, { expect: "Signed in" });
  await step("2. Fail", async () => { expect("got " + token).toBe(pw); });
});
`);
  const hold = path.join(t.repo, "hold");
  writeFileSync(path.join(t.qaDir, "flows", "wait.md"), "---\nid: wait\n---\n## Steps\n1. Wait\n");
  writeFileSync(path.join(t.qaDir, "scripts", "wait.flow.mjs"), `import { existsSync } from "node:fs";
import { flow, step } from "../lib/qa.mjs";
export default flow("Wait", async ({ page }) => {
  await step("1. Wait", async () => { while (!existsSync(${JSON.stringify(hold)})) await page.waitForTimeout(50); }, { screenshot: false });
});
`);
  try {
    assert.equal(t.qa("stamp", "--all").code, 0);
    let out = "";
    const run = spawn(process.execPath, [CLI, "run", "--skip-start"], { cwd: t.repo, env: { ...process.env, ...shell, NO_COLOR: "1", QA_HEADED: "" } });
    for (const s of [run.stdout, run.stderr]) s.on("data", (d) => (out += d));
    const done = new Promise((r) => run.on("close", r));
    const latest = () => path.join(t.qaDir, "reports", readlinkSync(path.join(t.qaDir, "reports", "latest")));
    const leaks = (dir) => {
      const found = [];
      for (const f of readdirSync(dir, { recursive: true })) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory() || /\.(jpg|png)$/.test(f)) continue;
        const texts = f.endsWith(".zip") ? readZip(readFileSync(p)).filter((e) => !/\.(jpeg|png)$/.test(e.name)).map((e) => e.data.toString("utf8")) : [readFileSync(p, "utf8")];
        for (const s of secretForms([NASTY, shell.CI_TOKEN])) if (texts.some((x) => x.includes(s))) found.push(`${f}: ${s}`);
      }
      return found;
    };
    // An interrupted run never gets to its last redaction, so a finished flow's logs must be clean already.
    for (let i = 0; !out.includes("▶ wait"); i++) {
      assert.ok(i < 400, out);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(readFileSync(path.join(latest(), "logs", "admin.log"), "utf8"), /typing \[REDACTED\] \[REDACTED\]\n\[stderr\] \[REDACTED\]/);
    assert.deepEqual(leaks(latest()), [], "while the run goes on");
    writeFileSync(hold, "");
    assert.equal(await done, 1, out);
    assert.match(out, /FAILED admin /);
    assert.match(out, /scrub: redacted \d+ secret/);

    const dir = latest();
    assert.deepEqual(leaks(dir), []);
    assert.ok(existsSync(path.join(dir, "traces", "admin.zip")));
    const r = JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8"));
    assert.equal(r.run.baseUrl, base);
    assert.match(r.run.id, /^2\d{7}-/);
    const f = r.flows[0];
    assert.deepEqual([f.id, f.status, f.steps.map((s) => s.status)], ["admin", "failed", ["passed", "failed"]]);
    assert.ok(existsSync(path.join(dir, f.steps[0].screenshot)), f.steps[0].screenshot);
    // Not in a file's name either, in the shape such a name gives it.
    const names = readdirSync(dir, { recursive: true }).filter((n) => /tr0ub|81xx/i.test(n));
    assert.deepEqual(names, []);
    assert.deepEqual([f.steps[0].screenshot, f.steps[0].snaps[0].screenshot], ["screens/admin/01-1-sign-in-with-redacted.jpg", "screens/admin/01-typed-redacted.jpg"]);
    assert.deepEqual(readdirSync(path.join(dir, "artifacts", "admin")), ["page--REDACTED-.html"]);
    assert.equal(f.steps[0].notes[1], "redact list: undefined");
    assert.match(f.steps[0].text, /Signed in as \[REDACTED\]/);
    assert.equal(f.steps[0].notes[0], '[REDACTED] [REDACTED] standard ["/favicon.ico"]', "the mode and ignoreRequests reach the runtime");
    assert.equal(f.trace[0].text, "Sign in with [REDACTED]");
    judge(dir, {
      judgedBy: "test", verdict: "fail", summary: "Fails.",
      steps: r.flows.flatMap((x) => x.steps.map((s) => ({ flow: x.id, step: s.index, verdict: s.status === "failed" ? "fail" : "ok", matches_spec: "yes", spec_reason: "yes" }))),
      findings: [{ id: "F1", severity: "minor", category: "product-bug", source: "check", title: "Wrong", flow: "admin", step: 2, evidence: [f.steps[1].screenshot] }],
    });
    const rep = t.qa("report");
    assert.equal(rep.code, 0, rep.out);
  } finally {
    writeFileSync(hold, "");
    server.close();
  }
});
