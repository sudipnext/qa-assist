# Guide: QA in any repo with QAGaze

This walks through setting up QAGaze in a repo, writing flows, running QA and reading the report. Sections
8 to 10 are the reference: commands, config and files. You talk to your coding agent (Claude Code, Codex,
Hermes…); it does the typing.

1. [Once per machine](#1-once-per-machine)
2. [Once per repo: start QA](#2-once-per-repo-start-qa)
3. [Writing flows](#3-writing-flows)
4. [Running QA](#4-running-qa)
5. [Reading the report](#5-reading-the-report)
6. [Day to day](#6-day-to-day)
7. [The knowledge store](#7-the-knowledge-store)
8. [Commands](#8-commands)
9. [Configuration](#9-configuration)
10. [Files of a run](#10-files-of-a-run)
11. [Troubleshooting](#11-troubleshooting)

---

## 1. Once per machine

1. **Node 20+** (`node -v`) and git.
2. **QAGaze itself**, with no global npm install:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/sudipnext/qagaze/main/install.sh | sh
   ```

   This clones the tool to `~/.qagaze`, installs its two dependencies there (Playwright and axe-core) and
   links a `qagaze` command into `~/.local/bin`. The command runs with Node 20 or newer (nvm installs are
   found too), else with Bun. Check with `qagaze --help`. To put things elsewhere, set `QAGAZE_HOME` (the
   clone) or `QAGAZE_BIN` (the command's folder) for the installer.
3. **The agent skill**, which teaches your agent what "start QA" means. The installer adds it for each agent
   whose folder exists: `~/.claude`, `~/.codex`, `~/.hermes`, `~/.agents`. Restart the agent so it picks the
   skill up. Installed another agent later? Run `qagaze install-skill`.
4. **A browser.** QAGaze uses, in this order: `browser.executablePath` in `qa.config.json`, Playwright's own
   Chromium, then a Chrome, Chromium, Brave or Edge it finds on the machine. The installer downloads
   Playwright's Chromium only when there's none. `qagaze doctor` says which one it will use, or prints the
   exact command that installs one.

Prefer npx? Every `qagaze …` command below also works as `npx -y github:sudipnext/qagaze …`.

---

## 2. Once per repo: start QA

1. Open your agent in the repo's root folder.
2. Say:

   > Start QA

   The agent works out what it can from the repo and asks you **once**. Before its first reply it:

   - runs `qagaze init --link-agents`, which creates `qagaze/` and adds a one-line pointer to it in your
     `AGENTS.md` / `CLAUDE.md`;
   - finds **where to test**: an app already running on your machine (`qagaze discover` lists the local
     ports that answer HTTP), else the start command your repo documents. A deployed URL only if you name
     one;
   - drafts a short set of flows (section 3), unless you already have some;
   - runs `qagaze crawl` ([Crawl every page](#crawl-every-page)): every page it can reach signed out.

   Then it sends **one** message with what it set up, the crawl's top findings, the drafted flows, the plan
   (what will run, what each flow does to your data, what won't run and why) and only the questions that
   need you:

   - **How much may QA change?** `standard` unless you say otherwise
     ([The plan and the QA mode](#the-plan-and-the-qa-mode)).
   - **Headed or headless browser?** Headless, which is faster, unless you say otherwise. The answer is saved
     as `browser.headed`.
   - The **names** of the variables to put in `.env.qa` (step 3).
   - Anything serious: a shared or deployed environment (may QA create data there?), a flow that spends money
     on a paid provider.
   - **A URL**, when your app can't run where the agent is (a missing env file, an external database). Start
     it the way you usually do and send the address. The agent tests that copy with `--url`, and meanwhile
     writes the test plan and drafts the flows.

   Reply "go", or say what to change. That one answer also approves the whole flow set. From there it
   writes the scripts, runs every flow, fixes its own script failures and reports, without checking in.
   Its playbook rules out testing production.
3. **You** create the test env file, `qagaze/.env.qa`: copy into it the variables the tests need from your
   app's env file, under the names your app already uses. Use a **test** account and test keys only. The
   agent finds the names in your `.env.example` or config code and is told never to read the values. A value
   that starts with `#` needs quotes.
4. The agent runs `qagaze doctor` until it prints **ready**, fixing what it can itself.
5. Commit `qagaze/`: flows, scripts, config, `lib/`, `AGENTS.md`, `PRACTICES.md` and `knowledge/`. Your team
   now shares the same QA setup and what it has learned. Git ignores `.env.qa` and `reports/`: through
   `qagaze/.gitignore`, and through the clone's own `.git/info/exclude`, so also on a branch that has no
   `qagaze/` yet. `init` and `update` write that second one, so every new clone needs `qagaze update` once;
   `qagaze doctor` says so. It also warns when your repo's own `.gitignore` keeps out files your team needs, as
   the usual Python one does with `lib/`.

Doing it by hand instead:

```bash
qagaze init --link-agents
qagaze discover                      # optional: which local ports answer HTTP
$EDITOR qagaze/qa.config.json        # app.baseUrl, app.start, app.healthPath (section 9)
$EDITOR qagaze/.env.qa               # the variables the tests need
qagaze doctor
```

---

## 3. Writing flows

A flow is one Markdown file in `qagaze/flows/`, describing **one whole user journey**, start to finish, in
plain language. You own these files. The agent turns each into `qagaze/scripts/<id>.flow.mjs`, a Playwright
script on `qagaze/lib/qa.mjs`.

There are two ways to get one:

- **Write it yourself:** `qagaze new checkout` creates `flows/checkout.md` from the template.
- **Describe it in chat:**

  > Add a QA flow: a guest can buy one item with the test card and sees an order number

  The agent drafts the file, writes and runs its script, and shows you the flow in its summary so you can
  correct it. Asking for the flow is the approval.

### The format

```markdown
---
id: checkout                       # the file name without .md
title: Guest can buy one item      # one line: what this flow proves
tags: [core, payments]             # for running subsets: "QA only payments"
requires: [STRIPE_TEST_CARD]       # variables it needs; without a value the flow is skipped, not failed
data: write                        # read (only looks), write (its own test data), setup (accounts, seeding)
# after: [signup]                  # optional: run after these flows (see "Long journeys" below)
# restart: before                  # optional: restart the app before this flow
# timeout: 20m                     # optional: this flow's time limit (default flowTimeout)
# budgets: { lcpMs: 4000 }         # optional: this flow's page budgets
---
## Steps
1. Open the first product on /shop
2. Add it to the cart and open the cart
3. Check out as a guest: any name, email qa+guest@example.test, card STRIPE_TEST_CARD
4. Place the order

## What good looks like
- After step 2: the cart shows 1 item and the right price
- After step 4: "Thank you" with an order number like #12345
- The order total equals item price + shipping

## Watch for
- The card form overlapping on smaller screens (this broke in March)
- Prices showing NaN or $0.00
```

| Section | What to put there | What the agent does with it |
|---|---|---|
| **Steps** | what a user does, in order, in the user's words, **numbered** | exactly one `step()` per numbered line, titled with the same number (`step("3. Check out as a guest", …)`), each with a screenshot |
| **What good looks like** | concrete, checkable outcomes | turned into assertions where possible (they set the gate), and judged on the screenshots where not |
| **Watch for** | known weak spots and things that broke before | looked for on every screenshot; reported as findings |

Lists in the front matter may be `[a, b]` or `- a` lines. Long `## Steps` can be grouped under sub-headings,
as long as the numbers go on. Two flows can't share an id.

### Rules of thumb

- **One whole journey per flow.** If the steps belong to the same user task, or one part needs what another
  creates (a project, an upload, saved settings), they are one flow: *set up the model → prompt → outline →
  deck → export PDF and PPTX → check both files*. That proves the journey works end to end, and no flow has
  to go looking for "the newest deck" an earlier flow left behind. Separate journeys ("Sign up", "Checkout",
  "Invite a teammate") are separate flows.
- **Write what a user sees, not selectors.** Say *Click "Save"*, not `#btn-primary-2`. The agent finds the
  selector in your source code. If something is tricky, add an optional `## Notes for the agent` section
  ("the Save button only appears after scrolling the modal").
- **Number the steps, one user action each.** Step 3 in your flow is step `3.` in the script and in the
  report. Name every choice a user makes ("pick **English**", "choose the *Modern* template"); the script
  makes exactly that choice and asserts it.
- **Make outcomes concrete.** *"The list has the 3 items I added, newest first"* beats *"the list looks
  right"*. Vague expectations give vague verdicts.
- **Name data by env variable**, never paste secrets: `sign in with TEST_EMAIL / TEST_PASSWORD`, and list
  the names in `requires`.
- **Files to upload** go in `qagaze/fixtures/`: `upload fixtures/invoice.pdf`.
- **Use tags** for subsets: `smoke` (fast, every time), `core` (main journeys), `slow` or `paid` (before a
  release).
- **Negative cases are flows too:** *"Wrong password shows 'Wrong email or password' and stays on /login"*.
- **Each flow starts in a fresh browser.** If it needs a signed-in user, sign in as its first step.

### Long journeys: `after`, `restart`, `timeout`

Split a journey only when it can't fit one time limit (raise `timeout:` first), and then chain the parts in
the front matter:

| Key | Example | What the runner does |
|---|---|---|
| `after` | `after: [deck-create]` | runs this flow after those flows (ties by id). It's skipped, with the reason (`after deck-create failed`), when one of them broke off, was stopped or was skipped. A flow that reached its end with only soft failures doesn't hold it back. A cycle or an unknown id is an error |
| `restart` | `restart: before` | restarts the app first with `app.restart`, or `app.stop` then `app.start`, and waits for `app.healthPath`. Use it to prove that what the journey saved survives a restart |
| `timeout` | `timeout: 25m` | this flow's time limit, instead of `flowTimeout`. A limit in the script, `flow(title, fn, { timeout })`, wins over both |

`qagaze flows` lists the flows in run order with these keys. `run --only <id>` runs just that flow, even if
it's `after` another one; name the earlier flows too to run the whole chain.

### A good first set for most apps

1. `smoke`: open the 5–10 most important pages; each loads with no error and no broken layout.
2. `login`: sign in, see your name, sign out.
3. Your **money path**: the one journey that must never break (checkout, create a project, generate a
   report…), start to finish as one flow.
4. A **settings** flow: change a setting, reload, and it's still saved.
5. One **negative** flow: wrong password, or an empty required field.

---

## 4. Running QA

Say any of these to your agent in the repo:

| Say | What runs |
|---|---|
| "Run QA" / "QA this branch" | every built flow (in a repo without `qagaze/`, "Start QA" begins with setup) |
| "Build scripts" / "build checkout" | no QA run: the agent writes and fixes scripts |
| "QA only checkout" / "QA the payments flows" | `--only checkout` / `--tag payments` |
| "Quick smoke test" | `--tag smoke` |
| "QA it and let me watch" | `--headed` for this run: you see the browser |
| "Crawl" / "check every page" | `qagaze crawl`: every page reachable from `/`, no scripts |
| "QA it on https://staging.example.com, just look" | `--url https://staging.example.com --mode read-only` |
| "Stop testing billing for now" | `qagaze flows --disable billing`; QA runs skip it until it's enabled again |

### The plan and the QA mode

Before the first run, and whenever the mode, the URL or the flow set changes, the agent shows you the plan
(`qagaze plan`): where it tests, which flows run and what each does to data, which don't and why, what it
needs from you, and what no flow covers yet. The **mode** is your one choice of how much QA may change:

| Mode | QA may | Runs flows with |
|---|---|---|
| `read-only` | browse, and sign in with accounts you gave | `data: read` |
| `standard` (default) | also create, change and delete its own test data through the app, and clean up | `read`, `write` |
| `full` | also sign up test accounts, and seed or reset data with your repo's own dev tools; for local or throwaway environments | `read`, `write`, `setup` |

`data:` is in the flow's front matter; a flow that doesn't say counts as `write`. `qagaze run` skips the
flows the mode doesn't allow and says so; `--mode` changes the mode for one run. The mode goes by that
label: it can't stop a script that is labelled `read` and writes anyway. A read-only run therefore records
every request that may change data and lists them in `summary.md` as "Writes seen in this read-only run".

`plan`, `doctor` and `run` warn when flows that write would run on a URL that isn't local. No mode allows
production, other people's data, real payments or hand-written SQL: those are rules in the agent's playbook.

### Your app: started, reused, stopped

- **Not up yet?** `qagaze run` and `qagaze crawl` start it with `app.start`, wait until every `app.healthPath`
  answers (anything below 500), and stop it at the end. They stop it however the run ends: a failure, a crash,
  Ctrl-C, a closed terminal. First `app.stop`, then a signal to everything `app.start` launched. `--keep-app`
  leaves it running and prints how to stop it. Only `kill -9` on `qagaze` itself leaves it behind, and then the
  next run or crawl ends it before it starts its own (not with `--skip-start` or `--url`).
- **Already up?** QAGaze tests it as it is and leaves it running. When it could have started the app itself
  (`app.start` is set), the run, the summary and the report warn that it didn't: the result is about whatever
  that process serves, maybe an older build, or another checkout. With several git worktrees, give each one
  its own port, or pass `--url`.
- **Somewhere else?** `--url <base>` on `doctor`, `plan`, `crawl` and `run` tests that address without
  editing the config. QAGaze then starts, stops and restarts nothing, and skips flows with
  `restart: before`.
- **Under a path?** With a base URL like `https://host/app`, health checks and the crawl stay under `/app`.
  Scripts must use `env.url("/login")`; a plain `page.goto("/login")` would drop the path.

One run or crawl goes at a time in a repo. A second one exits 2 and names the first.

### Two phases: build scripts, run QA

Building the scripts and running QA are **two separate phases**, and you start each with your own words.
The first "start QA" on a fresh repo does both, once. After that a QA run only runs the saved scripts, so
it's fast and its results can't be "fixed" mid-run.

**"Build scripts"**, for new flows, changed flows and scripts that broke:

1. `qagaze flows` shows which scripts need work:

   | State | Meaning | In a QA run |
   |---|---|---|
   | `ok` | written from the current flow | runs |
   | `missing-script` | no script yet | skipped, `not built` |
   | `unstamped` | a script without a stamp | skipped, `not built` |
   | `stale` | the flow changed since the stamp | skipped, `spec changed, rebuild` |
   | `edited` | the script changed since the stamp | skipped, `not built` |
   | `drift` | the script's steps don't match the flow's numbered steps | skipped, `not built` |
   | `broken` | Node can't read the script; the line and the error are listed below it | skipped, `not built` |
   | `no-spec` | a script without a flow | skipped, `not built` |

2. The agent writes the script, stamps it and runs it on its own (`qagaze run --only <id> --fail-fast`),
   watching it live. When the script is wrong (a selector, timing, a missed choice) it looks at the
   screenshot, the trace and the app's source, fixes it and reruns that flow, up to 5 times. A failure that
   is the app's stays a failure: that's a finding, not something to fix in the script.
3. **Paid or slow flows are built cheaply.** The agent maps every step to the real page and element in your
   source first, so runs confirm a script instead of discovering selectors. Once a run has made the costly
   thing (a generated deck, an upload), it fixes the later steps against it with a build switch,
   `qagaze run --only <id> --env QA_REUSE_DECK=<id>`: the script skips the steps that create it and opens
   the existing one. Such a run is labelled "build run (reused state)" and never counts as a QA result. At
   most 3 runs per paid flow recreate the costly state, the final full run included.

**"Run QA"**, with the scripts frozen:

1. `qagaze run` runs every built script once, in `after` order; a failing flow doesn't stop the others. It
   skips flows that aren't built, that you switched off, that the mode doesn't allow, or whose `requires`
   names have no value. Skips don't fail the run, but a run that skipped everything ends in
   `NOTHING TESTED`, which can't be reported as a pass. In CI, `--strict` fails both unbuilt flows and a run
   that tested nothing.
2. A failed check fails its flow and the run. That includes a **soft** check, which lets the flow go on to
   collect more evidence.
3. No script edits, no `--fail-fast`, no reuse switch and no reruns to get a pass. If a script or flow file
   changes meanwhile, the run isn't frozen and the report warns "scripts changed during the run".
4. The agent opens **every screenshot**, compares it with your flow, and notes anything visibly wrong even
   if you didn't ask about it: overlapping text, broken images, `undefined`, error toasts.
5. It sorts each failure into product bug, test bug, environment or flaky. A failure that is the script's
   fault, or a passed flow that wasn't the journey you described, is a **test bug** listed as **needs
   rebuild**: it's fixed when you say "build scripts", then you run QA again.
6. It writes `judgments.json`, builds the report and replies with the verdict, the top findings, how many
   bugs are new, recurring, regressed or fixed, what was skipped and why, and the path to `report.html`.
   Unbuilt flows are named last: `Not built: <ids>. Say "build scripts" to build them.`

### Scripts follow your flow

A green run proves nothing if the script didn't do what your flow describes, so QAGaze checks that it does:

- **Step traceability.** Every numbered step under `## Steps` is exactly one `step()` in the script, with the
  same number and in the same order. Helper steps your flow doesn't describe (putting a setting back, say)
  start with `setup:` or `0.`. `qagaze stamp <id>` refuses a script whose steps are missing, duplicated, out
  of order or not in the flow, and lists them.
- **Intent before code.** Before writing a script, the agent restates each step as the user action, where it
  happens and the visible result that proves it worked. The script drives the UI the way the flow says: no
  API shortcut or direct URL jump where the flow describes a user action. Every choice is made with an exact
  match (a `hasText: "English"` filter also matches "Auto (English)") and the chosen value is asserted. Lines
  of the flow that can't be automated are listed in the script's header comment and judged by eye.
- **Intent review.** `summary.md` and `review.md` list each numbered step beside the script step that did it.
  After a pass the agent records, per step, `matches_spec: yes/no` with a one-line reason; `qagaze report`
  refuses a pass when any step is `no`, or when a passed flow's steps weren't reviewed.

### Watching a run

- `run` prints a line per finished step: `  ✓ 3. Check out as a guest 2.1s`, or `  ✗ 4. Place the order 3.0s
  <error>`.
- `qagaze watch latest` prints where the run is, with the last failure and the newest screenshot;
  `qagaze watch latest --follow` prints each step with its screenshot path until the run ends. Each
  screenshot is written the moment its step ends.
- `qagaze stop latest` stops the running flow and its browser. The flow is recorded as **stopped**, not
  failed; flows that come `after` it are skipped and the rest of the run carries on (`--all` skips the rest
  too). The run's gate is then `STOPPED`, and its report can't be a pass.
- `run --fail-fast` ends a flow at its first failed step, even a soft one.

While it builds a script, the agent runs it in the background, follows it, looks at each screenshot as it
appears and stops the flow as soon as the script goes wrong, so a broken script doesn't spend credits or
time on the later steps.

The browser is hidden unless `browser.headed` is `true`. `--headed` / `--headless` override it for one run,
and so does `QA_HEADED=1` / `QA_HEADED=0` in your shell or `.env.qa`.

### The dashboard

`qagaze dashboard` prints a link to a local page. On it you can:

- watch a run live, with each screenshot as it's taken, and stop the flow;
- read the findings with their analysis and screenshots, set a **priority** (P0-P3) or another severity, or
  mark one a false positive, intended, not worth fixing or fine for now, and undo it. When a rule covers the
  finding, the page shows what the rule matches and how many findings that is, and asks before removing it;
- see what was checked and what wasn't;
- choose the mode, switch flows off, and approve the plan;
- send your agent a message.

Every click runs the same command the CLI has and is applied at once. The agent sees it, and your messages,
at its next turn (`qagaze inbox`); if it's idle, tell it "check the inbox". The page is served on your
machine only (127.0.0.1) and needs the key in its link, which changes each time it starts. Ctrl-C or
`qagaze dashboard --stop` ends it, and so does a minute on a branch without `qagaze/`.

### Crawl every page

`qagaze crawl` needs no flows or scripts. It opens the start page and follows every link to the same site,
breadth-first and signed out (it never logs in). Each page is one step with the usual evidence, checks and
budgets. A tall page gets one screenshot per screen, at most 6, also when it's an area inside the page that
scrolls, as in many dashboards.

```bash
qagaze crawl                                   # from /, depth 3, at most 50 pages
qagaze crawl --start / --start /settings       # also a page that no link leads to
qagaze crawl --exclude 'log-?out' --exclude '^/admin'
```

- **The gate fails** on a broken link (a page or file that answers 400 or more, or doesn't load), an uncaught
  page error, a page that stops responding, when no page could be crawled at all, and when the time runs out
  (`crawl.timeout`). What the crawl found until then is in the report, with the pages it didn't get to.
- **Listed, not gated:** console errors, failed requests on a page, and pages that answer 200 but show your
  app's "not found" page. To recognise those, the crawl asks for one made-up address,
  `/__qagaze-<random>`, which you'll see in your app's logs.
- **Listed, not visited:** other sites, excluded paths, links past `--depth` or `--max-pages`, more than 5
  query variants of one path, downloads and other non-HTML answers, and links that redirect to a page already
  seen, to another site or out of the base URL's path. Files, going by their ending (a PDF, a ZIP, an image),
  aren't opened: the crawl only asks whether they're there.
- **Slow pages:** every page over the LCP or CLS budget ([below](#accessibility-checks-and-page-budgets)) says
  so under Problems in the report's table of pages. The budget line names the worst one and says how many there
  are.
- `--include` and `--exclude` are regexes, matched case-insensitively against path and query. The default
  exclude is `(log[-_]?out|sign[-_]?out|delete|remove|destroy)`; your `--exclude` replaces it, so keep logout
  in yours.
- A page that still looks unfinished once it has loaded (an empty main area, a spinner, "Loading…") gets up
  to `crawl.settleMs` more. One that never finishes is marked `unsettled`.
- **Read the `note:` lines** at the end of the run and in the report. They say when the start page redirected
  to a sign-in, and name collapsed menus the crawl didn't open: add the pages behind them with `--start`.

The agent crawls once at setup and puts the top findings in its first message. After that it crawls only
when you ask.

### Accessibility checks and page budgets

After every step (crawl pages included), QAGaze runs **axe-core** on the page and records the rules it breaks
at or above `checks.a11yImpact`. It also keeps **page budgets**:

| Budget | Default max | Measured |
|---|---|---|
| `consoleErrors` | 0 | console errors, added up over the flow's steps |
| `failedRequests` | 0 | failed requests, added up |
| `lcpMs` | 2500 | Largest Contentful Paint in ms, the largest any step saw |
| `cls` | 0.1 | Cumulative Layout Shift, the largest any step saw |

Each has a mode, and so has `checks.a11y`: `warn` (the default: listed, the gate ignores it), `fail` (it
fails the gate) or `off`. In `qa.config.json`:

```json
"checks": { "a11y": "warn", "a11yImpact": "serious" },
"budgets": {
  "consoleErrors": { "max": 0, "mode": "fail" },
  "lcpMs": 4000,
  "cls": "off"
}
```

A flow overrides budgets in its front matter, inline or as an indented block:

```yaml
budgets:
  lcpMs: 4000 fail     # a max, a mode, or both
  cls: off
```

In a script, `step(name, fn, { a11y: false })` skips the accessibility check for that step, and
`{ expectStatus: 401 }` says that an error answer is what the step wants (a wrong password), so it isn't
counted as a failure.

The run's last lines say e.g. `2 accessibility rules broken, 3 across flows (warn) · 2 budget breaches (warn)`.
A step where the check couldn't run is counted as "not checked", which fails the gate in `fail` mode. The agent
turns a real barrier or a slow page into a finding and mentions the noise in a line.

### Secrets

QAGaze replaces secret values with `[REDACTED]` in every text file of a run and inside Playwright traces,
also where they're escaped, URL-encoded or in base64, and in the names of the files a run writes. It counts as
secret:

- values in `.env.qa` whose name contains KEY, TOKEN, SECRET, PASS, COOKIE, AUTH, CREDENTIAL, PRIVATE or
  SESSION. Not a plain setting: `true`, a bare address, or a word or short number under a name that says only
  AUTH, COOKIE, PRIVATE or SESSION;
- shell variables with such a name that a flow lists in `requires` or its script mentions, and any shell
  variable that is clearly a password, token or key (for CI, where there's no `.env.qa`);
- every name you add to `redactEnv`;
- common token shapes, wherever they come from: OpenAI, Anthropic, GitHub, Stripe, Google, Slack and AWS
  keys, JWTs, private keys, and Bearer and Basic headers.

`qagaze report`, `decide` and `triage` replace the same values in what the agent or you write:
`judgments.json`, `report.md`, the bug ledger, reasons and notes.

In screenshots, password and key-like fields are blacked out before the picture is taken. Add others with
`maskSelectors`, or put `data-qa-mask` on the element in your app. What is black in the picture is `[MASKED]`
in the recorded page text, the page title and the error of a failed check.

What it can't do:

- Values under 4 characters aren't redacted.
- A password that is an ordinary word or a short number (`river`, `2026`) is only redacted where it stands
  alone, and a demo one like `admin` or `test` not at all in what the agent or you write. **Use a distinctive
  test password.**
- Text your app prints on the page is in the screenshot, unless it's in a masked element. Nothing is masked inside
  an `<iframe>`, and of an inline element (a `<span>`) only its own line: to cover a field, mask the field.
- The Playwright trace of a failed flow shows masked elements as they are; only secret values are replaced in
  it. If that's too much for your data, set `browser.trace` to `"off"`.
- Downloaded files that aren't text (a PDF, an image) are kept as they are.
- A secret in a `decide --title` or `--url` pattern, or one you type into a file under `knowledge/` yourself,
  is not replaced.

---

## 5. Reading the report

Open `qagaze/reports/latest/report.html`.

- **Verdict** (top right) is the agent's call: Pass · Pass with issues · Fail · Inconclusive (failures were
  only test bugs or environment).
- **Flows passed x / y** is the gate: hard facts from the scripted checks, with how many steps failed. A red
  gate can never be a pass.
- **Findings** come in two groups, *Fix before release* and *Polish and questions*, sorted by your priority,
  then severity. Open one for the impact, the steps, expected and actual, the likely cause and fix, and every
  screenshot that shows it. Each says how it was found: "scripted check failed" is a fact, "agent-judged"
  means the agent saw it on a screenshot. *Needs a look* marks one the agent isn't sure about.
- **The flow contradicts a decision** is a third group: a scripted check fails on something you ruled intended,
  not worth fixing or a false positive. Then the flow has to change, not the app ([Decisions](#decisions)).
- Each finding also shows its **bug ledger status**: *New*, *Recurring ×n* or *Regressed* (section 7).
- **What was checked** lists the checks by area: passed, issue, failed, or not tested and why.
- **Fixed since last run** lists the bugs this run closed. **Accepted by decisions** lists findings a decision
  covers: they don't count toward the findings or the verdict.
- **Per flow**: a strip of step screenshots (click to enlarge) with the numbered flow step each one did, the
  agent's note, whether it matches your flow, and the error, console and network details.
- `report.md` is the same content, short enough to paste into a PR or Slack.

Disagree with a finding? Tell the agent: *"F2 isn't a bug, the avatar is optional, re-judge"*. It rebuilds the
report without rerunning anything. If it's intended, not worth fixing or simply wrong, say so (*"F2 is a false
positive"*): the agent records a decision right away, so the finding stops coming back. Tell it what matters
most (*"F3 first, F1 isn't a blocker"*) and it sets the priority or severity, which stays with the bug in
later runs. You can do all of this in the dashboard too.

`summary.md` compares the run with the last similar one: the same kind (run or crawl), URL and `--env`, and for
a crawl the same settings. Runs of a single flow, made to build it, don't count.

---

## 6. Day to day

- **UI changed and a script broke?** The report lists the flow as *needs rebuild*. Say "build scripts" (or
  "build <flow>"), then "run QA" again. You don't touch scripts.
- **Requirements changed?** Edit the flow. Its script shows as `stale`, and QA runs skip it until you say
  "build scripts".
- **Changed the app's code?** Restart an app you keep running if it serves a build, or QA tests the old one.
- **Why did a flow fail?** A failed flow keeps a Playwright trace. The first command opens a window that
  replays it action by action, with the DOM, network and console at each one. The second is for when nobody is
  at a screen (your agent, CI): it prints what each action waited for and found. `trace.network` in the same
  zip holds the requests.

  ```bash
  npx playwright show-trace <run>/traces/<flow>.zip
  unzip -p <run>/traces/<flow>.zip trace.trace | grep -E '"type":"(log|console)"'
  ```

- **Testing as another user?** Pass who it is with `--env`, for example `--env TEST_USER_ID=42`, not by
  editing `.env.qa`. QAGaze stores `--env` values with the run, so it doesn't take one user's run as proof
  that another user's bug is gone.
- **CI:** `qagaze run --strict` gates on the scripted checks alone. Pass test secrets as environment
  variables; they're redacted like the ones in `.env.qa`. Judging needs an agent, so do that locally or in an
  agent job.
- **New QAGaze version:** `qagaze upgrade` updates the tool and the installed skill. Then run `qagaze update`
  in each repo and commit it: it refreshes `lib/qa.mjs`, `AGENTS.md`, `PRACTICES.md` and the flow template,
  and leaves your flows, scripts and config alone. `qagaze doctor` and `qagaze run` say when a repo is behind,
  or when a teammate has a newer version and you need `qagaze upgrade` first. Upgrade as a team, so that
  everyone's runs count by the same rules. Coming from 0.6.0? The
  [changelog](../CHANGELOG.md#coming-from-060) has the steps.

---

## 7. The knowledge store

`qagaze/knowledge/` is what QA has learned about your app, committed with the repo. The agent writes most of
it and you review it in PRs.

| Path | What |
|---|---|
| `bugs/<id>.md` | the **bug ledger**, one file per bug. QAGaze writes the front matter and the `## Evidence` list; the agent writes `## Repro` and `## Root cause`. Anything else you add is kept |
| `decisions/<slug>.md` | **decisions**: your rulings on findings, written by `qagaze decide` |
| `flows/<id>.md` | the agent's notes for one flow (selectors, waits, quirks); front matter `routes:` and `files:` tie it to the app |
| `lessons.md` | lessons that hold for every flow |
| `app.md` | the test plan: features, their risk, the flows that cover them, and what isn't covered yet (lines with `not yet:` show in `qagaze plan`) |
| `archive/` | fixed bugs moved out of `bugs/` |

### The bug ledger

`qagaze report` files the run's findings, except test bugs and environment problems, and prints
`bug ledger: 2 new · 1 recurring · 0 regressed · 1 fixed since last run`. Reporting a run again doesn't count
it twice, and build runs and runs whose scripts changed don't touch the ledger.

**Is it the same bug?** The same title in the same flow is the same bug, whatever numbers, dates and ids the
title holds, also when its step or category changed. A failed check is recognised under another title too, by
its step, error and element, and in a crawl by its page. What the agent sees under one title in a crawl and in
a flow is one bug. The category and severity are those of the newest run that saw it.

**When is it fixed?**

- A bug a scripted check found closes when its own step passes again, whatever the other steps of the flow
  did. In a crawl that's its page; a broken link also closes when no page links to it any more, or when it
  now redirects to a page that works. A crawl doesn't close a bug that a flow's check
  found, nor a flow run one that the crawl's check found. When the check can't settle it (the script no longer
  has that step, or the flow or crawl that showed the bug didn't run), the agent has to look.
- Any other bug, one the agent saw on a screenshot for example, closes only when the agent looked for it where
  it was seen and put its id under `fixed` in `judgments.json`. Not being mentioned isn't proof: the report
  lists it as "Still open, not checked again in this run". A `flaky` bug always needs this, since one pass
  proves nothing.
- Neither closes on a run that couldn't tell: another site or `--env`, a step that didn't run, a flow that
  wasn't the journey you described, a page the crawl didn't visit. When a bug's check passes and only another
  `--env` or site keeps it open, `qagaze report` says so and names both: run again with that one to close it.

A bug's status is `open`, `regressed` (fixed, then seen again), `fixed`, `flaky` or `wontfix` (a decision
covers it).

### Decisions

When you say a finding is intended or not worth fixing, the agent records it at once:

```bash
qagaze decide latest:F2 --kind intended --reason "The avatar is optional"
qagaze decide 826cc1b85e54 --kind accept-until --expires 2027-03-01 --reason "Fix planned in Q1"
qagaze decide --url 'analytics\.example' --kind ignore --reason "Blocked by ad blockers"
qagaze decide latest:F4 --kind false-positive --reason "The banner slides in by design"
```

From then on matching findings move to *Accepted by decisions*. `intended`, `ignore` and `false-positive` set
the bug to `wontfix`; `accept-until` stops matching after its date and is then listed under *Decisions to
review*. A decision on a bug that's already fixed leaves it fixed and counts if it comes back.
`qagaze decisions --remove <id>` takes a decision back and gives the bug the status it had before; for a rule
(`--title`, `--url`), every finding it matches counts again.

A failed scripted check is never suppressed and the gate never changes: the decision is shown next to it, and
it fails every run until the flow agrees with you. Change the step or "What good looks like" in
`qagaze/flows/<id>.md` and say "build <flow>"; for a crawled page, add it to `crawl.exclude`.

### Priority and severity

The agent judges how bad a bug is; how urgent it is, is your call:

```bash
qagaze triage latest:F1 --priority p0 --note "Blocks the launch"
qagaze triage 826cc1b85e54 --severity minor      # replaces the agent's; "none" gives it back
```

`p0` is fix now, `p1` before the release, `p2` soon, `p3` when there's time. It's saved in the bug's file, so
it holds for every later run.

### Recall, and keeping it small

The agent never reads `knowledge/` whole. Before building or judging a flow it runs `qagaze recall <flow>`,
which prints one short brief: open and regressed bugs, decisions that apply, the flow's notes, its last 3
results and the top of `lessons.md`. For "QA this branch" it uses `qagaze recall --changed`, the flows tied to
the files changed since the main branch. That works best when each flow's notes name its `routes:` and
`files:` (globs like `src/cart/**` and `*.{ts,tsx}` are fine).

After every "build scripts" the agent runs `qagaze knowledge --check`, which lists old fixed bugs, expired
decisions, notes about files or flows that are gone, open bugs whose flows no longer exist, built flows
without `routes:` and a `lessons.md` that has grown too long. `--apply` archives the old fixed bugs (they come
back when they're found again); the agent fixes the rest by hand.

---

## 8. Commands

Each command takes `--help`. `<ids>` is a comma-separated list. `[run]` is a run's id, its path or `latest`,
which is also the default.

### `run` and `crawl`

| Option | For | |
|---|---|---|
| `--url <base>` | both | test the app at this address; start, stop and restart nothing |
| `--headed`, `--headless` | both | show or hide the browser for this run |
| `--skip-start` | both | don't start the app; fail if it isn't up |
| `--keep-app` | both | leave the app running if QAGaze started it |
| `--only <ids>` | run | just these flows. With **one** id it runs that flow whatever its script's state, for building |
| `--tag <tags>` | run | flows with one of these tags |
| `--mode <mode>` | run | `read-only`, `standard` or `full` for this run |
| `--strict` | run | unbuilt flows, or a run that tested nothing, fail the gate (for CI) |
| `--fail-fast` | run | end each flow at its first failed step, soft ones included |
| `--env KEY=VALUE` | run | a variable for the scripts, repeatable, stored with the run. Not for secrets: a name with KEY, TOKEN, SECRET or PASSWORD in it is refused, and one with PASS, COOKIE, AUTH, CREDENTIAL, PRIVATE or SESSION too, unless the value is a plain setting such as `true`. Names that start with `QA_` are QAGaze's own, except the build switch `QA_REUSE_<THING>=<id>`, which needs `--only <one id>` |
| `--start <path>` | crawl | where to start, repeatable |
| `--depth <n>` | crawl | how many links deep |
| `--max-pages <n>` | crawl | stop after this many pages |
| `--include <regex>`, `--exclude <regex>` | crawl | which links to follow, repeatable |

Scripts see the shell's variables, then `.env.qa`, then `--env`; the last one that has a value wins.

### The others

| Command | What it does |
|---|---|
| `qagaze init [--dir <repo>] [--force] [--link-agents]` | create `qagaze/`. `--dir`: the repo to set up (default: the git repo you're in); `--force`: overwrite existing files; `--link-agents`: add a pointer to your `AGENTS.md` / `CLAUDE.md` |
| `qagaze new <id> [--title "…"]` | a new flow from the template |
| `qagaze flows [--json]` | the flows in run order, their script's state and what they do to data |
| `qagaze flows --disable <ids> [--reason "…"]`, `--enable <ids>` | switch flows off and on for QA runs |
| `qagaze stamp <id…>` or `--all` | mark scripts as written from the current flows |
| `qagaze discover [--ports 3000,8080] [--json]` | local ports that answer HTTP, with title, server and process |
| `qagaze doctor [--url <base>]` | check the whole setup |
| `qagaze plan [--only <ids>] [--tag <tags>] [--mode <mode>] [--url <base>] [--build] [--json]` | what a run would do. `--build`: count unbuilt flows as built, to plan a "build scripts" |
| `qagaze watch [run] [--follow]` | what a run is doing now, or every step until it ends |
| `qagaze stop [run] [--all]` | stop the running flow, or the whole run |
| `qagaze report [run]` | check `judgments.json`, build `report.html`, update the bug ledger |
| `qagaze report --draft [run] [--force]` | write a `judgments.json` with every step that ran, to fill in. `--force`: replace the one that's there |
| `qagaze bugs [--status open,regressed] [--json]` | the bug ledger |
| `qagaze decide <bug id>` or `<run>:<finding>` | rule on a finding, with `--kind <kind>` and `--reason "…"`; `--expires YYYY-MM-DD` for `accept-until`; `--by <who>`; `--id <slug>` names its file |
| `qagaze decide --title <regex>` or `--url <regex>` | the same for a whole class of findings; `--category <c>` and `--flows <ids>` narrow it |
| `qagaze decisions [--json] [--remove <id>]` | list the decisions, or take one back |
| `qagaze triage <bug id>` or `<run>:<finding>` | `--priority p0`…`p3`, `--severity <s>` (or `none`), `--note "…"`, `--by <who>` |
| `qagaze dashboard [--port <n>] [--stop]` | the local page. Port 4477, or the next free one |
| `qagaze inbox [--all] [--peek] [--json]` | for the agent: what's new from the dashboard. `--peek` doesn't mark it read |
| `qagaze recall <flow…> [--lines <n>] [--json]` | the brief for these flows; `crawl` works too |
| `qagaze recall --route <path>`, `--files <paths>`, `--changed [--base <branch>]` | the same for the flows tied to a route, to files or to this branch's changes |
| `qagaze knowledge [--check [--apply]] [--json]` | what the store holds, or what to tidy |
| `qagaze update` | refresh the files QAGaze owns in this repo |
| `qagaze upgrade` | update the installed tool and skill |
| `qagaze install-skill [--agent claude,codex,hermes,agents] [--project]` | install the agent skill. `--project`: into this repo instead of your home folder |

### Exit codes

| Code | `run` and `crawl` | Other commands |
|---|---|---|
| `0` | nothing failed (also when every flow was skipped) | done |
| `1` | a check failed, a flow was stopped, or `--strict` found something unbuilt or untested | `doctor`: not ready · `stamp`: refused · `watch`: still running or interrupted · `stop`: nothing was running · `upgrade`: git failed · any: a file can't be read or written |
| `2` | a usage or config mistake, or another run is going in this repo | a usage or config mistake · `report`: `judgments.json` isn't valid, or the run has no results · `recall --changed`: git failed |
| `3` | the app didn't start, or didn't come back after a restart | |
| `129`, `130`, `143` | interrupted: terminal closed, Ctrl-C, SIGTERM. The run has no results | |

---

## 9. Configuration

`qagaze/qa.config.json`. A wrong value is an error that names the key, not a silent default. A key QAGaze
doesn't know gets a warning, with the one you probably meant.

| Key | Default | Meaning |
|---|---|---|
| `cli` | set by `init` | how the agent calls QAGaze: `qagaze`, or the npx command |
| `mode` | `"standard"` | how much QA may change: `read-only`, `standard` or `full` ([section 4](#the-plan-and-the-qa-mode)) |
| `disabled` | `{}` | flows QA runs skip, with why: `{ "billing": "no test cards yet" }`. `qagaze flows --disable` and the dashboard write it |
| `app.baseUrl` | `"http://localhost:3000"` | where the app answers; may have a path |
| `app.start` | `""` | how to start it, e.g. `npm run dev` or `docker compose up -d web`. Empty: you start it |
| `app.stop` | `""` | how to stop it, when `start` launches something in the background, e.g. `docker compose stop web` |
| `app.restart` | `""` | for flows with `restart: before`. Empty: `app.stop`, then `app.start` |
| `app.cwd` | `".."` | the folder those commands run in, relative to `qagaze/` |
| `app.healthPath` | `"/"` | a path or URL that answers once the app is ready, or a list when several must: `["/", "http://localhost:4000/health"]` |
| `app.startTimeoutSec` | `180` | how long to wait for that |
| `app.logs` | `""` | a command whose output is saved as `app.log` in each run, e.g. `docker compose logs --no-color --since 30m web` |
| `browser.headed` | `false` | show the browser on every run |
| `browser.viewport` | `{ "width": 1366, "height": 900 }` | the window's size |
| `browser.executablePath` | `""` | the browser to use, e.g. `/usr/bin/google-chrome` |
| `browser.trace` | `"on-failure"` | keep a Playwright trace for each failed flow, or `"off"` ([why you might](#secrets)) |
| `checks.a11y` | `"warn"` | the accessibility check: `warn`, `fail` or `off` |
| `checks.a11yImpact` | `"serious"` | the lowest impact that counts: `minor`, `moderate`, `serious`, `critical` |
| `budgets` | see [above](#accessibility-checks-and-page-budgets) | page budgets: `consoleErrors`, `failedRequests`, `lcpMs`, `cls` |
| `maskSelectors` | `[]` | more elements to black out in screenshots and hide in the recorded text, e.g. `["#api-key"]` |
| `redactEnv` | `[]` | more variables whose values are secret, by name |
| `ignoreRequests` | `["/favicon.ico"]` | failed requests to leave out, by a part of their URL, with the console errors they cause |
| `flowTimeout` | `"10m"` | the time limit for one flow. It needs a unit: `90s`, `10m`, `1h` |
| `crawl.start` | `"/"` | where a crawl starts: a path or a list |
| `crawl.depth`, `crawl.maxPages` | `3`, `50` | how far it goes |
| `crawl.include`, `crawl.exclude` | `[]`, logout and delete links | regexes, as lists |
| `crawl.settleMs` | `5000` | how much longer an unfinished page gets; `0` = don't wait |
| `crawl.timeout` | 15 s a page | the time limit for the whole crawl, e.g. `"20m"`; at least `flowTimeout` unless you set it |
| `knowledge.recallLines` | `150` | the longest `qagaze recall` brief |
| `knowledge.recallLessons` | `30` | how many lines of `lessons.md` it includes |
| `knowledge.archiveAfterRuns` | `10` | when a fixed bug counts as old |
| `knowledge.lessonsMaxLines` | `80` | when `lessons.md` counts as too long |

---

## 10. Files of a run

`qagaze/reports/runs/<date>-<time>-<commit>/`, in this machine's local time. `qagaze/reports/latest` points at
the newest.

| File | |
|---|---|
| `report.html` | the visual report |
| `report.md`, `judgments.json` | written by the agent: the short report, and its verdict on every step |
| `summary.md` | the facts on one page: flows, times, steps beside your numbered steps, accessibility, budgets, the first 20 failed requests and console errors, and what changed since the last run |
| `review.md` | the agent's worksheet: every step with what to compare it with |
| `results.json` | every fact QAGaze recorded: script hashes, `frozen`, times, console, requests, page text |
| `live.md`, `live.jsonl` | the run as it happens |
| `ledger.json` | how `qagaze report` filed the findings, so a second report doesn't count them twice |
| `screens/<flow>/` | step screenshots, `NN-<step>.jpg`, or `NN-<step>-FAILED.jpg` |
| `artifacts/<flow>/` | files the flow downloaded |
| `traces/<flow>.zip` | a Playwright trace for each failed flow |
| `logs/<flow>.log` | each flow's own output |
| `app-start.log`, `app.log` | what `app.start` printed, and the output of `app.logs` |

An interrupted run has no `results.json`, `summary.md` or report.

---

## 11. Troubleshooting

| Problem | Fix |
|---|---|
| `run` exits 3: "app.start exited with code …" or "app did not become healthy at …" | the message ends with the last lines of `app-start.log`; the whole file is in the run's folder. Check `app.start`, `app.cwd`, `app.healthPath` and `app.startTimeoutSec` |
| "a run is already going in this repo" | wait for it (`qagaze watch latest --follow`) or end it (`qagaze stop latest --all`). If there's really none, delete `qagaze/reports/run.lock` |
| "the app is up, but … answers 404: right port and healthPath?" | another app may be on that port, or `app.healthPath` is wrong |
| "the app still answers at … after stopping it" | something `app.start` launched lives on, usually a container: set `app.stop` |
| `NOTHING TESTED`, or a flow is **skipped** | a name in `requires` has no value, the mode doesn't allow it, you switched it off, or it isn't built. `qagaze plan` says which |
| a run that used to pass now fails on a soft check | 0.6.0 let those pass; now a failed soft check fails the flow and the run. Fix the app or the script, or remove the check |
| "flowTimeout must be a time like 90s, 10m or 1h" | give it a unit |
| no browser found | run `qagaze doctor`: it prints the command that installs one. Or set `browser.executablePath` |
| `doctor`: "Playwright doesn't resolve" | the tool's dependencies aren't installed: run the command it prints, or `qagaze upgrade` |
| a script is `stale` or `edited` | the flow or the script changed since the stamp. Say "build scripts", or run `qagaze stamp <id>` if the script is still right |
| a script is `drift`, or `stamp` refuses | its steps don't match the flow's numbered steps; `qagaze flows` lists why |
| "step N … never finished: is `await` missing before step()?" | put `await` before every `step()` in the script |
| "scripts changed during the run" | a script or flow file changed while it ran; run QA again |
| `report`: "run … has no results.json" | that run is still going or was interrupted; `qagaze watch <id>` says which. The message names the last run that has results: `qagaze report <that id>` |
| a bug stays open though it's gone | a bug from a scripted check needs its own step to pass, with the same `--env` and site. For any other, ask the agent to look where it was seen and list its id under `fixed`. `qagaze report` says why a listed bug stays open, and names the other `--env` or site when only that keeps it open |
| a finding comes back as **new** every run | its title changes between runs. Ask the agent to keep the title the same |
| `crawl` misses pages | they're behind a sign-in or a collapsed menu (add them with `--start`), past `--depth` or `--max-pages`, excluded, or the time ran out (`crawl.timeout`). `results.json` → `crawl.skipped` says which |
| `crawl` marks a page `unsettled` | it was still loading after `crawl.settleMs`; raise it if the page is just slow. An endless spinner is a finding |
| the dashboard says "This link isn't valid any more" | it was restarted, so the key changed; run `qagaze dashboard` again for the current link |
| a secret shows in a screenshot or a file | see [Secrets](#secrets): `maskSelectors` or `data-qa-mask` for screenshots, `redactEnv` for files |
| a headed run fails with "Missing X server or $DISPLAY" | on Linux, set `DISPLAY` (e.g. `:0`) in your shell or `.env.qa`; `qagaze doctor` checks it. Or run with `--headless` |
