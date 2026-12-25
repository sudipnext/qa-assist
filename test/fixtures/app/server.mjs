// Tiny app used only by qagaze's own tests. Not an example of anything.
//
// App pages: / (home), /login, /dashboard (needs the session cookie), /export (download link).
// Always-on planted problems: /dashboard requests a missing avatar (404) and logs a console error.
//
// Crawl site: a "Site" nav on / links /about, /pricing, /blog, /contact and /help; /blog links
// /blog/hello-week. / also links an external origin (https://example.com/) and /logout: a crawl
// must not follow either one (/logout clears the session cookie).
//
// Switchable bugs: env FIXTURE_BUGS, a comma list ("all" = every bug; unset/empty = none, and
// then every crawl page is clean). Each bug sits on a page a crawl reaches from /.
//   bug               page               what's wrong                                    found by
//   broken-link       / (Site nav)       a "Careers" link to /careers, which is a 404    crawl
//   console-error     /blog              an inline script throws (uncaught TypeError)    crawl
//   api-500           /pricing           its fetch to /api/plans returns 500             crawl
//   unlabelled-input  /contact           the phone input has no label, no placeholder    a11y
//   missing-alt       /about             the team photo <img> has no alt                 a11y
//   slow-page         /help              main content renders after ~3.5 s (LCP > 2.5 s) budgets
//   layout-shift      /blog/hello-week   a banner is inserted above the article after    budgets
//                                        load (CLS > 0.1; clean: it's in the HTML)
import http from "node:http";
import { writeFileSync } from "node:fs";

const PORT = Number(process.env.PORT || 4317);
const USER = process.env.APP_USER || "qa@example.test";
const PASS = process.env.APP_PASSWORD || "correct-horse-battery";
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid)); // lets app.stop find it
const SESSION = "s3ss10n-" + Math.random().toString(36).slice(2);

const BUG_NAMES = ["broken-link", "console-error", "api-500", "unlabelled-input", "missing-alt", "slow-page", "layout-shift"];
const requested = (process.env.FIXTURE_BUGS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const BUGS = new Set(requested.includes("all") ? BUG_NAMES : requested);
for (const b of BUGS) if (!BUG_NAMES.includes(b)) console.error(`tinyapp: unknown FIXTURE_BUGS entry "${b}" (known: ${BUG_NAMES.join(", ")})`);
const bug = (name) => BUGS.has(name);

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title} · Tinyapp</title>
<style>body{font:16px system-ui;margin:0}header{background:#222;color:#fff;padding:12px 20px}main{padding:20px}
.err{color:#b00}.card{border:1px solid #ddd;border-radius:8px;padding:16px;max-width:420px}</style></head>
<body><header>Tinyapp <nav style="display:inline;margin-left:16px"><a style="color:#fff" href="/">Home</a> · <a style="color:#fff" href="/dashboard">Dashboard</a></nav></header><main>${body}</main></body></html>`;

const cookieOk = (req) => (req.headers.cookie || "").includes(`sid=${SESSION}`);

// ---- crawl site ----
// No heading, "Sign in" link or "Pricing" text here: existing flows assert the single heading and
// link on /, and test/fixtures/pw/soft.mjs needs "Pricing" to be missing from /.
const siteNav = () => `<nav aria-label="Site"><ul>
<li><a href="/about">About</a></li><li><a href="/pricing">Plans</a></li><li><a href="/blog">Blog</a></li>
<li><a href="/contact">Contact</a></li><li><a href="/help">Help</a></li>${bug("broken-link") ? `<li><a href="/careers">Careers</a></li>` : ""}
</ul></nav>
<footer><p><a href="https://example.com/">Our partner (external)</a> · <a href="/logout">Log out</a></p></footer>`;

const TEAM_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160"><rect width="320" height="160" fill="#cde"/><circle cx="100" cy="80" r="40" fill="#468"/><circle cx="220" cy="80" r="40" fill="#864"/></svg>`;
const PLANS = [{ name: "Free", price: 0 }, { name: "Team", price: 12 }];
const lorem = "Tinyapp keeps the week in one place: plans, tasks and the notes that go with them. ";
const paras = (n, text = lorem) => Array.from({ length: n }, () => `<p>${text.repeat(4)}</p>`).join("");

const sitePages = {
  "/about": () =>
    page("About", `<h1>About us</h1><p>We are a small team that likes short weeks.</p>
<img src="/static/team.svg" width="320" height="160"${bug("missing-alt") ? "" : ` alt="The Tinyapp team"`}>
<p><a href="/">Back home</a></p>`),
  "/pricing": () =>
    page("Pricing", `<h1>Pricing</h1><ul id="plans"><li>Loading plans…</li></ul><p><a href="/">Back home</a></p>
<script>fetch("/api/plans").then((r) => (r.ok ? r.json() : Promise.reject(new Error("plans: HTTP " + r.status))))
.then((plans) => { document.getElementById("plans").innerHTML = plans.map((p) => "<li>" + p.name + ": $" + p.price + "/mo</li>").join(""); })
.catch(() => { document.getElementById("plans").innerHTML = '<li class="err">Couldn\\'t load plans</li>'; });</script>`),
  "/blog": () =>
    page("Blog", `<h1>Blog</h1><ul><li><a href="/blog/hello-week">Hello, week</a></li></ul><p id="count"></p><p><a href="/">Back home</a></p>
<script>${bug("console-error") ? `const posts = undefined; document.getElementById("count").textContent = posts.length + " posts";` : `const posts = ["hello-week"]; document.getElementById("count").textContent = posts.length + " post";`}</script>`),
  "/blog/hello-week": () => {
    const banner = `<div id="banner" style="height:280px;background:#ffe9a8;padding:20px;box-sizing:border-box">New: weekly reviews are here.</div>`;
    const article = `<article><h1>Hello, week</h1>${paras(8)}<p><a href="/blog">All posts</a></p></article>`;
    if (!bug("layout-shift")) return page("Hello, week", banner + article);
    // Inserted after load with no space reserved, so the whole article jumps down 280px. Two frames later at least:
    // on a busy machine the page may not have been painted yet, and what nobody saw can't jump.
    return page("Hello, week", `${article}
<script>const shift = () => document.querySelector("main").insertAdjacentHTML("afterbegin", ${JSON.stringify(banner)});
addEventListener("load", () => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(shift)), 300));</script>`);
  },
  "/contact": () =>
    page("Contact", `<h1>Contact</h1><form method="post" action="/contact">
<p><label>Name <input name="name"></label></p><p><label>Email <input name="email" type="email"></label></p>
<p>${bug("unlabelled-input") ? `Phone <input name="phone" type="tel">` : `<label>Phone <input name="phone" type="tel" placeholder="Phone"></label>`}</p>
<p><label>Message <textarea name="message"></textarea></label></p><button type="submit">Send</button></form><p><a href="/">Back home</a></p>`),
  "/help": () => {
    const content = `<h1 style="font-size:48px">Help centre</h1>${paras(6, "Find answers about plans, tasks, exports and your account. ")}<p><a href="/">Back home</a></p>`;
    if (!bug("slow-page")) return page("Help", `<div id="content">${content}</div>`);
    // The largest content paints ~3.5 s after load starts, so LCP lands well past 2.5 s.
    return page("Help", `<div id="content"></div>
<script>setTimeout(() => { document.getElementById("content").innerHTML = ${JSON.stringify(content)}; }, 3500);</script>`);
  },
};

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (code, html, headers = {}) => (res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", ...headers }), res.end(html));
    if (url.pathname === "/") return send(200, page("Home", `<h1>Welcome to Tinyapp</h1><p>Plan your week.</p><a href="/login">Sign in</a>${siteNav()}`));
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
    if (req.method === "GET" && sitePages[url.pathname]) return send(200, sitePages[url.pathname]());
    if (url.pathname === "/logout") return send(303, "", { Location: "/", "Set-Cookie": "sid=; Max-Age=0; Path=/; HttpOnly" });
    if (url.pathname === "/static/team.svg") return send(200, TEAM_SVG, { "Content-Type": "image/svg+xml" });
    if (url.pathname === "/api/plans") {
      if (bug("api-500")) return send(500, JSON.stringify({ error: "plans service unavailable" }), { "Content-Type": "application/json" });
      return send(200, JSON.stringify(PLANS), { "Content-Type": "application/json" });
    }
    if (url.pathname === "/contact" && req.method === "POST") return send(303, "", { Location: "/contact?sent=1" });
    send(404, page("Not found", "<h1>Not found</h1>"));
  })
  .listen(PORT, "127.0.0.1", () => console.log(`tinyapp on http://127.0.0.1:${PORT}`));
