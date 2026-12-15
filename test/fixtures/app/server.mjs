// Tiny app used only by qa-assist's own end-to-end test. Not an example of anything.
// Pages: / (home), /login, /dashboard (needs the session cookie), /export (download link).
// Planted problems: /dashboard requests a missing avatar (404) and logs a console error.
import http from "node:http";
import { writeFileSync } from "node:fs";

const PORT = Number(process.env.PORT || 4317);
const USER = process.env.APP_USER || "qa@example.test";
const PASS = process.env.APP_PASSWORD || "correct-horse-battery";
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid)); // lets app.stop find it
const SESSION = "s3ss10n-" + Math.random().toString(36).slice(2);

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title} · Tinyapp</title>
<style>body{font:16px system-ui;margin:0}header{background:#222;color:#fff;padding:12px 20px}main{padding:20px}
.err{color:#b00}.card{border:1px solid #ddd;border-radius:8px;padding:16px;max-width:420px}</style></head>
<body><header>Tinyapp <nav style="display:inline;margin-left:16px"><a style="color:#fff" href="/">Home</a> · <a style="color:#fff" href="/dashboard">Dashboard</a></nav></header><main>${body}</main></body></html>`;

const cookieOk = (req) => (req.headers.cookie || "").includes(`sid=${SESSION}`);

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (code, html, headers = {}) => (res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", ...headers }), res.end(html));
    if (url.pathname === "/") return send(200, page("Home", `<h1>Welcome to Tinyapp</h1><p>Plan your week.</p><a href="/login">Sign in</a>`));
    if (url.pathname === "/login" && req.method === "GET")
      return send(200, page("Sign in", `<div class="card"><h1>Sign in</h1>${url.searchParams.get("e") ? `<p class="err" role="alert">Wrong email or password</p>` : ""}
<form method="post" action="/login"><p><label>Email <input name="email" type="email"></label></p>
<p><label>Password <input name="password" type="password"></label></p><button type="submit">Sign in</button></form></div>`));
    if (url.pathname === "/login" && req.method === "POST") {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const f = new URLSearchParams(body);
        if (f.get("email") === USER && f.get("password") === PASS)
          return send(303, "", { Location: "/dashboard", "Set-Cookie": `sid=${SESSION}; Path=/; HttpOnly` });
        send(303, "", { Location: "/login?e=1" });
      });
      return;
    }
    if (url.pathname === "/dashboard") {
      if (!cookieOk(req)) return send(303, "", { Location: "/login" });
      return send(200, page("Dashboard", `<h1>Dashboard</h1><p>Signed in as <b data-testid="user">${USER}</b></p>
<img src="/api/avatar.png" alt="avatar" width="48" height="48"><p><a href="/export">Export your data</a></p>
<p><button id="logout" onclick="document.cookie='sid=; Max-Age=0; Path=/';location='/'">Sign out</button></p>
<script>const profile = undefined; console.error("profile not loaded: " + (profile && profile.name));</script>`));
    }
    if (url.pathname === "/export") {
      if (!cookieOk(req)) return send(303, "", { Location: "/login" });
      return send(200, page("Export", `<h1>Export</h1><p>Your data is ready.</p><a id="dl" href="/api/export.csv">Download CSV</a>`));
    }
    if (url.pathname === "/api/export.csv") {
      if (!cookieOk(req)) return send(401, "unauthorized", { "Content-Type": "text/plain" });
      return send(200, "day,task\nmon,plan\ntue,build\n", { "Content-Type": "text/csv" });
    }
    if (url.pathname === "/healthz") return send(200, "ok", { "Content-Type": "text/plain" });
    send(404, page("Not found", "<h1>Not found</h1>"));
  })
  .listen(PORT, "127.0.0.1", () => console.log(`tinyapp on http://127.0.0.1:${PORT}`));
