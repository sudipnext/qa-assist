# Guide: QA in any repo with QAGaze

This walks through setting up QAGaze in a repo and writing flows, then running QA, reading the report
and day-to-day use. You talk to your coding agent (Claude Code, Codex, Hermes…); it does the typing.

---

## 1. Once per machine

1. **Node 20+** (`node -v`) and git.
2. **QAGaze itself**, with no global npm install:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/sudipnext/qagaze/main/install.sh | sh
   ```

   This clones the tool to `~/.qagaze`, installs its two dependencies there (Playwright and
   axe-core, pinned in `package.json`) and links a `qagaze` command into `~/.local/bin`. That command runs with Node ≥ 20, finding nvm installs too, or with Bun. It also installs the agent skill
   into `~/.claude/skills`, `~/.codex/skills`, `~/.hermes/skills` and `~/.agents/skills`, which teaches the
   agents what "start QA" means. Restart your agent afterwards so it picks the skill
   up. Check with `qagaze --help`.
3. **A browser.** `install.sh` installs Playwright's Chromium unless it, or a system Chrome/Chromium,
   is already there. QAGaze uses, in order: `browser.executablePath` in `qa.config.json`, Playwright's
   Chromium, then a system Chrome/Chromium (`google-chrome`, `chromium`, …). No browser at all? Run
   `npx playwright install chromium`. `qagaze doctor` prints the browser it will use.

   Prefer npx? Every `qagaze …` command below also works as `npx -y github:sudipnext/qagaze …`.

---

## 2. Once per repo: start QA

1. Open your agent in the repo's root folder.
2. Say:

   > Start QA

   The agent works out what it can from the repo and asks you **once**. Before its first reply it:

   - runs `qagaze init --link-agents`, which creates `qagaze/` (`qa.config.json`: how to reach
     your app; `flows/`: what to test; `scripts/`: Playwright flow scripts, written later; `fixtures/`; `reports/` and
     `.env.qa`, both gitignored) and adds a one-line pointer to it in your `AGENTS.md` / `CLAUDE.md`;
   - finds **where to test**: an app already running on your machine (`qagaze discover`, read-only,
     lists local ports that answer HTTP with their page title), else the start command your repo
     documents (a docker compose service, a dev script, a Makefile target), which `qagaze run` then
     uses. A deployed URL only if you name one;
   - drafts a short set of flows (section 3), unless you already have some;
   - once `qagaze doctor` says ready, runs `qagaze crawl` (section 4, *Crawl every page*): every
     page it can reach, signed out, with no scripts needed.

   Then it sends **one** message with what it set up, the crawl's top findings (broken links, page
   errors, accessibility issues), the drafted flows, the plan (what will run, what each flow does to your
   data, what won't run and why) and only the questions that need you:

   - **How much may QA change?** `standard` unless you say otherwise: it creates and cleans up its own test
     data through the app. `read-only` only looks; `full` may also sign up test accounts and reset a local
     database (section 4, *The plan and the QA mode*).
   - **Headed or headless browser?** Headless (faster) unless you say otherwise. It saves the answer as
     `browser.headed` in `qa.config.json` and never asks again.
   - The env variable **names** to copy into `.env.qa` (step 3 below).
   - Anything serious: testing a shared or deployed environment (may it create data there?), a flow
     that spends money on a paid provider.
   - **A URL**, when your app can't run where the agent is (a missing env file, an external database):
     start it the way you usually do and send the address (`http://localhost:3000`, a preview, staging). The
     agent tests that copy with `--url` and meanwhile writes the test plan and drafts the flows.

   Reply "go", or say what to change. That one answer also approves the whole flow set. From there it
   writes the scripts, runs every flow, fixes its own script failures and reports, without checking in.
   It never tests production.
3. **You** create the test env file. The agent tells you which variable names the tests need (it finds
   them in your `.env.example` or config code) and never reads the values:

   > Create `qagaze/.env.qa` and copy into it the variables the tests need from your existing env file,
   > keeping the names your app already uses.

   Use a **test** account and test keys only, never production credentials. The file is gitignored.
4. The agent runs `qagaze doctor` until it prints **ready**, fixing what it can itself.
5. Commit `qagaze/`: flows, scripts, config, `lib/`, `AGENTS.md`, `PRACTICES.md`, `knowledge/`. Your team now
   shares the same QA setup (and what it has learned, section 7), and anyone with the skill can run it.

<details><summary>Doing it by hand instead</summary>

```bash
qagaze init --link-agents
qagaze discover                      # optional: which local ports answer HTTP
$EDITOR qagaze/qa.config.json        # baseUrl, app.start, app.healthPath
$EDITOR qagaze/.env.qa               # the variables the tests need, copied from your app's env
qagaze doctor
```

`qa.config.json` fields:

| Field | Example | Meaning |
|---|---|---|
| `mode` | `standard` | how much QA may change: `read-only`, `standard` or `full` (section 4) |
| `disabled` | `{ "billing": "no test cards yet" }` | flows QA runs skip, with why; set by `qagaze flows --disable` and the dashboard |
| `app.baseUrl` | `http://localhost:3000` | where the app answers |
| `app.start` | `npm run dev` / `docker compose up -d web` | run from the repo root when the app isn't already up; leave empty if you always start it yourself or test a deployed URL |
| `app.stop` | `docker compose stop web` | only needed when `start` runs something in the background |
| `app.restart` | `docker compose restart web` | optional: how flows with `restart: before` restart the app; empty = `app.stop` then `app.start` |
| `app.healthPath` | `/api/health` | a cheap URL that answers once the app is ready |
| `app.logs` | `docker compose logs --no-color --since 30m web` | its output is saved as `app.log` in each run, for triage |
| `browser.headed` | `false` | `true` shows the browser window on every run; `run --headed` / `--headless` override it once |
| `browser.executablePath` | `/usr/bin/google-chrome` | optional: the Chrome/Chromium to use instead of Playwright's Chromium |
| `maskSelectors` | `["#api-key-field"]` | extra fields to black out in screenshots (password and key-like inputs are masked already) |
| `ignoreRequests` | `["/favicon.ico", "analytics"]` | failed requests to leave out of the evidence |
| `flowTimeout` | `10m` | maximum time for one flow (a flow's own `timeout:` overrides it) |
| `browser.trace` | `"on-failure"` | keep a Playwright trace for each failed flow; `"off"` keeps none |
| `checks.a11y` | `"warn"` | axe-core after every step: `warn`, `fail` (violations fail the gate) or `off` (section 4) |
| `checks.a11yImpact` | `"serious"` | the lowest impact that counts: `minor`, `moderate`, `serious`, `critical` |
| `budgets` | `{ "lcpMs": { "max": 2500, "mode": "warn" } }` | page budgets: `consoleErrors`, `failedRequests`, `lcpMs`, `cls` (section 4) |
| `crawl` | `{ "start": "/", "depth": 3, "maxPages": 50 }` | defaults for `qagaze crawl`; also `include` / `exclude` (regex strings) and `settleMs` (section 4) |
| `knowledge` | `{ "recallLines": 150 }` | limits for the knowledge store (section 7) |

</details>

---

## 3. Writing flows

A flow is one Markdown file in `qagaze/flows/`, describing **one whole user journey**, start to
finish, in plain language. You own these files. The agent turns each into
`qagaze/scripts/<id>.flow.mjs` (a Playwright script on `qagaze/lib/qa.mjs`) and keeps the script
in sync whenever you edit the flow.

There are two ways to get one:

- **Write it yourself:** `qagaze new checkout` creates `flows/checkout.md`
  from the template.
- **Describe it in chat:**

  > Add a QA flow: a guest can buy one item with the test card and sees an order number

  The agent drafts the file, writes and runs its script, and shows you the flow in its summary so you
  can correct it. Asking for the flow is the approval; it doesn't stop to check with you first.

### The format

```markdown
---
id: checkout                       # file name without .md; lowercase-and-dashes
title: Guest can buy one item      # one line: what this flow proves
tags: [core, payments]             # for running subsets: "QA only payments"
requires: [STRIPE_TEST_CARD]       # .env.qa names it needs; without them the flow is skipped, not failed
data: write                        # read (only looks), write (its own test data), setup (accounts, seeding)
# after: [signup]                  # optional: run after these flows (see "Long journeys" below)
# restart: before                  # optional: restart the app before this flow
# timeout: 20m                     # optional: this flow's time limit (default flowTimeout)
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
| **What good looks like** | concrete, checkable outcomes | turned into hard assertions where possible (they set the gate), and judged on the screenshots where not |
| **Watch for** | known weak spots and things that broke before | looked for on every screenshot; reported as findings |

### Rules of thumb

- **One whole journey per flow.** If the steps belong to the same user task, or one part needs what
  another creates (a project, an upload, saved settings), they are one flow: e.g. *set up the model →
  prompt → outline → deck → check its slides → put a generated image into a slide → export PDF and PPTX
  → check both files*. That proves the journey works end to end, and no flow has to go looking for "the
  newest deck" an earlier flow left behind. Separate journeys ("Sign up", "Checkout", "Invite a
  teammate") are separate flows.
- **Write what a user sees, not selectors.** Say *Click "Save"*, not `#btn-primary-2`. The agent finds the
  selector in your source code. If something is tricky, add an optional `## Notes for the agent` section
  ("the Save button only appears after scrolling the modal").
- **Number the steps, one user action each.** Step 3 in your flow is step `3.` in the script and in the
  report, so you can check the script did what you wrote. Name every choice a user makes ("pick
  **English**", "choose the *Modern* template"); the script makes exactly that choice and asserts it.
- **Make outcomes concrete.** *"Shows an order number"* beats *"checkout works"*. *"The list has the 3 items
  I added, newest first"* beats *"the list looks right"*. Vague expectations give vague verdicts.
- **Name data by env variable**, never paste secrets: `sign in with TEST_EMAIL / TEST_PASSWORD`. Use the
  names from your app's env, and list them in `requires`.
- **Files to upload** go in `qagaze/fixtures/`: `upload fixtures/invoice.pdf`.
- **Use tags** for subsets: `smoke` (fast, every time), `core` (main journeys), `slow` or `paid` (expensive
  ones you run before a release).
- **Negative cases are flows too:** *"Wrong password shows 'Wrong email or password' and stays on
  /login"*.
- **Each flow starts in a fresh browser.** If it needs a signed-in user, sign in as its first step.

### Long journeys: `after`, `restart`, `timeout`

Split a journey only when it can't fit one time limit (raise `timeout:` first), and then chain the parts
explicitly in the front matter:

| Key | Example | What the runner does |
|---|---|---|
| `after` | `after: [deck-create]` | runs this flow after those flows (ties by id). If one of them failed, errored, timed out or was skipped, this flow is skipped with reason `after deck-create failed`. A cycle or an unknown id stops the run with a clear error |
| `restart` | `restart: before` | restarts the app first with `app.restart`, or `app.stop` then `app.start`, and waits for `app.healthPath`; the summary records `restarted app before <id> (Ns)`. Use it to prove that what the journey saved survives a restart |
| `timeout` | `timeout: 25m` | this flow's time limit, in the same format as `flowTimeout` (which it overrides) |

`qagaze flows` lists the flows in run order with these keys. `run --only <id>` runs just that flow,
even if it's `after` another one; name the earlier flows too to run the whole chain.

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
| "Start QA" / "QA this branch" | every flow (in a repo without `qagaze/`, "Start QA" begins with setup) |
| "QA only checkout" / "QA the payments flows" | `--only checkout` / `--tag payments` |
| "Quick smoke test" | `--tag smoke` |
| "QA it and let me watch" | `--headed` for this run: you see the browser |
| "QA it without the window" | `--headless` for this run |
| "Crawl" / "check every page" | `qagaze crawl`: every page reachable from `/`, no scripts |
| "QA it on https://staging.example.com, just look" | `--url https://staging.example.com --mode read-only` |
| "Stop testing billing for now" | `qagaze flows --disable billing`; QA runs skip it until it's enabled again |

Headed or headless by default comes from `browser.headed` in `qa.config.json` (asked once at setup).
`QA_HEADED=1` / `QA_HEADED=0` in your shell or `.env.qa` overrides it too. On Linux a headed browser needs
your desktop's display: `qagaze doctor` warns if `DISPLAY` isn't set; on GNOME/Wayland it also finds
`/run/user/<uid>/.mutter-Xwaylandauth.*` and uses it as `XAUTHORITY` when that's unset.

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
flows the mode doesn't allow and says so. No mode allows production, other people's data, real payments or
hand-written SQL. `--mode` changes it for one run.

**A copy that runs elsewhere:** `--url <base>` on `doctor`, `plan`, `crawl` and `run` tests that address
without editing the config. QAGaze then starts, stops and restarts nothing (flows with `restart: before` are
skipped).

### The dashboard

`qagaze dashboard` prints a link to a local page; ask your agent for it, or run it yourself. On it you can:

- watch a run live: the current step, each screenshot as it's taken, and a button to stop the flow;
- read the findings with their analysis and screenshots, set a **priority** (P0-P3) or another severity, or
  mark one a false positive, intended, not worth fixing or fine for now (and undo it);
- see what was checked and what wasn't;
- choose the mode, switch flows off, and approve the plan;
- send your agent a message.

Every click runs the same command the CLI has and is applied at once. The agent sees it, and your messages,
at its next turn (`qagaze inbox`); if it's idle, tell it "check the inbox". The page is served on your
machine only (127.0.0.1) and needs the key in its link, which changes each time it starts. Ctrl-C or
`qagaze dashboard --stop` ends it.

### Two phases: build scripts, run QA

Building the scripts and running QA are **two separate phases**, and you start each with your own
words:

- **"build scripts"** (or "build checkout"): the agent writes, watches, fixes and stamps scripts, for
  new flows, flows whose spec changed (`stale`) or whose script drifted (`drift`), and any script you
  say broke.
- **"run QA"** (or "start QA" once set up): the agent runs the built scripts and reports. It never
  builds or fixes anything during a QA run and never stops to ask. Flows without a built script are
  skipped and listed at the end of the report: `Not built: <ids>. Say "build scripts" to build them.`

The first "start QA" on a fresh repo builds the approved flows once (there's nothing to run yet), then
runs QA. After that, a QA run only runs the saved scripts and reports what they found, so it's fast and
its results can't be "fixed" mid-run.

**Build scripts** (when you ask: new flows, a changed flow, a script that broke):

1. `qagaze flows` finds flows with no script, whose flow changed since the script was written
   (`stale`), or whose script no longer follows the flow's numbered steps (`drift`). The agent writes or
   refreshes those scripts (see *Scripts follow your flow* below).
2. It runs each new script on its own (`qagaze run --only <id> --fail-fast`), watching it live (see
   *Watching a run* below). When the script is wrong (a selector, timing, a missed choice) it looks at
   the screenshot, the flow's Playwright trace and the app's source, fixes the script, stamps it and
   reruns that flow, up to 5 times.
   A failure that is the app's stays a failure: that's a finding for the QA run, not something to fix.
3. **Paid or slow flows are built cheaply.** The agent reads your repo before the first run and maps
   every step of the flow to the real page and element (with a step → element map in the script's
   header), so runs confirm a script instead of discovering selectors. Once a run has made the costly
   thing (a generated deck, an upload), it fixes the later steps against it with a build switch,
   `qagaze run --only <id> --env QA_REUSE_DECK=<id>`: the steps that create it are skipped and the
   script opens the existing one. Such a run is labelled "build run (reused state)" and never counts as
   a QA result. At most 3 runs per paid flow recreate the costly state, the final recorded run included;
   that final run is the whole flow from the start, without the switch.

**Running QA** (the scripts are frozen):

1. `qagaze run` goes ahead with the flows whose script is built (`ok` in `qagaze flows`) and skips
   the rest: no script, unstamped, `drift` or no spec as `not built`, `stale` as `spec changed,
   rebuild`. It also skips flows you switched off and flows the mode doesn't allow. Skipped flows don't fail the run (exit 0 unless a check really failed); in CI, `--strict`
   makes them fail the gate.
2. `qagaze run` starts the app if needed and runs every script once in Chromium with Playwright
   (headless unless you chose headed), which takes seconds per flow. A failing flow doesn't stop the
   others. It records a screenshot, URL, visible text, console errors and failed requests for every step, prints a line per
   step as it ends, and ends with the wall-clock time per flow and in total. No `--fail-fast`, no script
   edits, no reuse switch and no reruns to get a pass: if a script or flow file changes during the run, the run is marked
   not frozen and the report warns "scripts changed during the run". Flows that change a setting put it
   back at the end.
3. The agent opens **every screenshot**, compares it with your flow, and notes anything visibly wrong
   even if you didn't ask about it: overlapping text, broken images, `undefined`, error toasts.
   For a flow that passed it also does an **intent review**: it walks the step screenshots in order
   beside your numbered steps and confirms the journey is the one you described (the right page, the
   right data, the right result). Judging adds findings; it never changes a result.
4. It sorts each failure into: product bug · test bug · environment · flaky. A failure that is the
   script's fault (the app changed, a selector is out of date), or a passed flow that wasn't the journey
   you described, is a **test bug** listed as **needs rebuild**. It gets rebuilt when you say "build
   scripts", then you run QA again.
5. It writes `judgments.json`, builds `report.html` (which updates the bug ledger, section 7), writes
   a short `report.md`, and replies with the verdict, the top findings, how many bugs are new,
   recurring, regressed or fixed, what it skipped and why, what needs a rebuild, and the path to the
   report.
   When flows were skipped as unbuilt, the report ends with `Not built: <ids>. Say "build scripts" to
   build them.`

### Scripts follow your flow

A green run proves nothing if the script didn't do what your flow describes, so QAGaze checks that
it does:

- **Step traceability.** Every numbered step under `## Steps` is exactly one `step()` in the script,
  titled with the same number (`3. …`), in the same order. Sub-checks go inside it. Helper steps your
  flow doesn't describe (signing in first, putting a setting back) start with `setup:` or `0.`.
  `qagaze stamp <id>` refuses a script whose steps are missing, duplicated, out of order or not in
  the flow, and lists them. A stamped script edited later shows as `drift` in `qagaze flows`.
- **Intent before code.** Before writing a script, the agent restates each step as the user action,
  where it happens (page and element) and the visible result that proves it worked, taken from *What
  good looks like* and *Watch for*. The script drives the UI the way the flow says: no API shortcut,
  direct URL jump or pre-seeded data where the flow describes a user action (unless the flow calls that
  step setup). Every choice is made explicitly, with an exact match, and the chosen value is asserted
  (a `hasText: "English"` filter also matches "Auto (English)"). Each step asserts the visible result,
  not just "no error". Every *What good looks like* and *Watch for* line maps to an assertion or a
  `note()` the agent checks; lines that can't be automated are listed in the script's header comment.
- **Intent review.** `summary.md` and `review.md` list each numbered step beside the script step that
  did it, its result and screenshot. After a pass the agent records, per step, `matches_spec: yes/no`
  with a one-line reason; `qagaze report` refuses a Pass when any step is `no`, or when a passed
  flow's steps weren't reviewed.

### Watching a run

A run reports each step as it happens, so a wrong script can be stopped and fixed early:

- `run` prints `  ✓ 03 open settings 2.1s` or `  ✗ 05 save 3.0s  <error>` per finished step.
- `<run>/live.md` shows the current flow and step, elapsed time, the last failure and the newest
  screenshot; `<run>/live.jsonl` gets every event (step start and end, notes, failures) as it happens.
  Secrets are redacted there like everywhere else in the run dir.
- Each step's screenshot is written the moment the step ends: `screens/<flow>/NN-<step>.jpg`, or
  `NN-<step>-FAILED.jpg` (the viewport, as a JPEG, to keep it fast; `screenshot: "full"` for the whole page).
- `qagaze watch latest` prints `live.md` (exit 0 finished, 1 still running); `--follow` keeps printing
  each step with its screenshot path until the run ends.
- `qagaze stop latest` stops the running flow and its browser. The flow is recorded as **stopped**,
  not failed; flows that come `after` it are skipped, and the rest of the run carries on (`--all` skips
  them too). A stopped run's gate is `stopped`, and its report can't be judged a pass.
- `run --fail-fast` ends a flow at its first failed step, even a `soft` one.

How the agent uses it while building a script (never during a QA run): it runs the flow in the
background with `qagaze run --only <id> --fail-fast`, follows it with `qagaze watch latest --follow`,
and looks at each new step screenshot as it appears, comparing it with what the step expects. When a
step goes wrong because of the script (wrong element, wrong page, a required choice not made, waiting
on the wrong thing), it runs `qagaze stop latest`, fixes the script, stamps it and reruns that flow.
Once the script behaves, it runs that flow once more without `--fail-fast` to confirm it. Flows that
spend money on a paid provider get watched closely, so a broken script doesn't spend credits on later
steps.

### Crawl every page

`qagaze crawl` needs no flows or scripts. It starts the app like `run` does, opens the start page and
follows every same-origin `<a href>` link, breadth-first, signed out (it never logs in). Each page is
one step with a screenshot and the usual evidence, and the accessibility checks and budgets below run
on it too.

```bash
qagaze crawl                                   # from /, depth 3, at most 50 pages
qagaze crawl --start /docs --depth 2 --max-pages 20
qagaze crawl --exclude 'logout' --exclude '^/admin'
```

- `--include` / `--exclude` are regexes, repeatable, matched case-insensitively against path + query.
  The default exclude is `(logout|log-out|signout|sign-out|delete|remove)`; your `--exclude` replaces
  it, so keep logout in yours. `qa.config.json` → `crawl` sets the defaults.
- A page that still looks unfinished when it has loaded (an empty main area, a spinner or skeleton,
  "Loading…") gets up to `crawl.settleMs` more (default 5000 ms, `0` = don't wait), so late content, a slow
  LCP and late layout shifts are caught. One that never finishes is marked `unsettled` in the report.
- Listed but not visited: other origins (external), excluded paths, links past `--depth` or
  `--max-pages`, more than 5 query variants of one path, non-HTML files.
- **Gate:** fails on a broken link (a page that answers 400 or more, or doesn't load) and on an
  uncaught page error. Console errors and failed sub-requests are listed, not gated.
- The run dir is a normal one (flow id `crawl`): `results.json` → `crawl` has the pages, broken links
  (with the page that links to them), external and skipped links. `summary.md`, `review.md` and
  `report.html` show them as tables, and the agent judges it like any run.

The agent crawls once at setup and puts the top findings in its first message. After that it crawls
only when you ask.

### Accessibility checks and page budgets

After every step (crawl pages included), QAGaze runs **axe-core** on the page and records the
violations at or above `checks.a11yImpact` (default `serious`), each under the step that first showed
it. It also records **page budgets**:

| Budget | Default max | Measured |
|---|---|---|
| `consoleErrors` | 0 | console errors, added up over the flow's steps |
| `failedRequests` | 0 | failed requests (`ignoreRequests` still applies), added up |
| `lcpMs` | 2500 | Largest Contentful Paint in ms, the largest any step saw |
| `cls` | 0.1 | Cumulative Layout Shift (Chrome's session-window definition), the largest any step saw |

Each has a mode: `warn` (the default: listed in the report, the gate ignores it), `fail` (a breach fails
the gate) or `off`. `checks.a11y` works the same way for accessibility. In `qa.config.json`:

```json
"checks": { "a11y": "warn", "a11yImpact": "serious" },
"budgets": {
  "consoleErrors": { "max": 0, "mode": "fail" },
  "lcpMs": { "max": 2500, "mode": "warn" }
}
```

A budget can also be just a number (the max) or just a mode (`"off"`). A flow overrides them in its
front matter, as an indented block or inline:

```yaml
budgets:
  lcpMs: 4000 fail     # a max, a mode, or both
  cls: off
# or: budgets: { lcpMs: 4000, consoleErrors: 2 fail }
```

An unknown budget name or a bad value is a usage error (exit 2). A step can skip the axe check with
`step(name, fn, { a11y: false })`. The run's last line says e.g. `1 a11y violation (warn) · 2 budget
breaches (warn)`; `summary.md`, `review.md` and `report.html` list each, with the step where the worst
value was seen. The agent triages them like console errors: a real barrier becomes a finding with
category `accessibility`, a slow or shifting page one with category `performance`.

---

## 5. Reading the report

Open `qagaze/reports/latest/report.html`.

- **Verdict** (top right) is the agent's call: Pass · Pass with issues · Fail · Inconclusive (failures were
  only test bugs or environment).
- **Scripted checks x/y** is the gate: hard facts from the assertions. A red gate can never be a Pass.
- **Findings** come in two groups, *Fix before release* and *Polish and questions*, sorted by your priority,
  then severity. Open one for the impact, the steps, expected vs actual, the likely cause and fix, and every
  screenshot that shows it. *Needs a look* marks one the agent isn't sure about. Each says *how it was found*: "scripted check failed" (fact),
  "agent-judged" (the agent saw it on a screenshot), or "from captured requests" / "from console errors".
  **New** marks findings that weren't in the last run, and each finding shows its bug ledger status
  (*New*, *Recurring ×n*, *Regressed*; section 7).
- **What was checked** lists the checks by area: passed, issue, failed, or not tested and why.
- **Fixed since last run** lists ledger bugs whose flow passed this time without them. **Accepted by
  decisions** lists findings a decision covers: they don't count toward the findings or the verdict.
- **Per flow**: a strip of step screenshots (click to enlarge), with the numbered flow step each one
  did, the agent's note, whether it matches your flow ("matches spec" or "not what the spec says:
  <reason>"), and the error, console and network details for failed steps.
- `report.md` is the same content, short enough to paste into a PR or Slack.

Disagree with a finding? Tell the agent: *"F2 isn't a bug, the avatar is optional, re-judge"*. It edits
`judgments.json` and rebuilds the report without rerunning anything. If it's intended, not
worth fixing or simply wrong, say so (*"F2 is a false positive"*): the agent records a decision right away
(section 7), so the finding stops coming back. Tell it what matters most (*"F3 first, F1 isn't a blocker"*)
and it sets the priority or severity, which stays with the bug in later runs. You can do all of this in the
dashboard too.

---

## 6. Day to day

- **UI changed and a script broke?** In the QA run the agent triages it as a test bug and lists the
  flow as *needs rebuild*. Say "build scripts" (or "build <flow>") and it rebuilds that script, then
  "run QA" again. You don't touch scripts.
- **Requirements changed?** Edit the flow `.md`. Its script shows as `stale`; QA runs skip it as
  `spec changed, rebuild` until you say "build scripts".
- **How long does a run take?** `run`, `summary.md` and `report.html` show the wall-clock time per flow
  and in total (`results.json` → `run.timing`).
- **The agent learns things** about your app (slow pages, a tour popup to dismiss) and writes them in
  `qagaze/knowledge/` (section 7). Commit it too, and review it in PRs like code.
- **New QAGaze version:** `qagaze upgrade` updates the tool, then `qagaze update` in a repo
  refreshes its `lib/qa.mjs`, `AGENTS.md` and `PRACTICES.md`. Your flows and scripts are left alone.
- **Formerly qa-assist?** QAGaze is the same tool under a new name. In each repo, run
  `npx -y github:sudipnext/qagaze update` (or rerun the install script from step 2, then
  `qagaze update`): it renames `qa-assist/` to `qagaze/` (with `git mv` when it's tracked; commit the
  move) and repoints your `AGENTS.md` / `CLAUDE.md` and the `cli` in `qa.config.json`. Then
  `qagaze install-skill` swaps the agent skill. `.env.qa`, `qa.config.json` and the `QA_*` variables
  stay as they are. The old `qa-assist` command works in 0.6 with a notice and is removed in 0.7.
- **Coming from QAGaze 0.5 (k6)?** Run `qagaze update`: it installs `lib/qa.mjs` and removes the
  k6 runtime `lib/qa.js`; it also adds the `knowledge/` files and moves `NOTES.md` to
  `knowledge/lessons.md`. Old k6 scripts (`scripts/<id>.k6.js`) show as `legacy-k6` in `qagaze
  flows`, and QA runs skip them as `k6 script, rebuild for Playwright`. Say "build scripts" and the agent
  rewrites them as `scripts/<id>.flow.mjs` (mostly mechanical: the same steps and locators), stamps them
  and deletes the `.k6.js` files. Load mode (`run --load`) is gone.
- **Why did a flow fail?** A failed flow keeps a Playwright trace in the run dir, `traces/<flow>.zip`:
  `npx playwright show-trace <run>/traces/<flow>.zip` replays it action by action, with the DOM,
  network and console at each one.
- **CI:** `qagaze run` exits `0` or `1` from the scripted checks alone, so CI
  can gate on it. Judging needs an agent, so do it locally or in an agent CI job.

---

## 7. The knowledge store

`qagaze/knowledge/` is what QA has learned about your app, committed with the repo. The agent writes
most of it and you review it in PRs; QAGaze owns the bug files' front matter.

| Path | What |
|---|---|
| `bugs/<fingerprint>.md` | the **bug ledger**: one file per bug. QAGaze writes the front matter (status, severity, your priority, category, flows, first and last seen, times seen, fixed in) and the `## Evidence` list; the agent fills `## Repro` and `## Root cause` for new bugs, and QAGaze never overwrites them |
| `decisions/<slug>.md` | **decisions**: your rulings on findings, written by `qagaze decide` |
| `flows/<id>.md` | the agent's notes for one flow (selectors, waits, quirks); front matter `routes:` and `files:` tie it to the app |
| `lessons.md` | lessons that hold for every flow; a lesson seen in a second flow moves here |
| `app.md` | the app map and test plan: features, their risk, the flows that cover them, and what isn't covered yet (lines with `not yet:` show in `qagaze plan`) |
| `archive/` | fixed bugs moved out of `bugs/` by `knowledge --check --apply` |

**The bug ledger.** Every `qagaze report` files the run's findings (not test bugs or environment
problems). A finding's fingerprint is its flow, category and title (for a failed check: the step and its
error), so the same bug in a later run is **recurring**, one that comes back after it was fixed (or
archived) is **regressed**, and an open bug whose flow passed without it is **fixed**. The report prints
`bug ledger: 2 new · 1 recurring · 0 regressed · 1 fixed since last run`. Reporting the same run again
doesn't count it twice. Runs that aren't frozen (a build run with a reuse switch, scripts changed during
the run) don't touch the ledger. `qagaze bugs [--status open,regressed]` lists it; a bug's status is
`open`, `regressed`, `fixed`, `flaky` or `wontfix`.

**Decisions.** When you say a finding is intended or not worth fixing, the agent records it at once:

```bash
qagaze decide latest:F2 --kind intended --reason "The avatar is optional"
qagaze decide 826cc1b85e54 --kind accept-until --expires 2027-03-01 --reason "Fix planned in Q1"
qagaze decide --url 'analytics\.example' --kind ignore --reason "Blocked by ad blockers"
qagaze decide latest:F4 --kind false-positive --reason "The banner slides in by design"
```

`intended`, `ignore` and `false-positive` set the bug to `wontfix`; `accept-until` stops matching after `--expires`. From
then on `qagaze report` moves matching findings to *Accepted by decisions*: they don't count toward
the findings or the verdict. A failed scripted check is never suppressed and the gate never changes;
the decision is shown next to it. `qagaze decisions` lists them; expired ones show under *Decisions
to review*. `qagaze decisions --remove <id>` takes one back and reopens the bug it closed.

**Priority and severity.** The agent judges how bad a bug is; how urgent it is, is your call:

```bash
qagaze triage latest:F1 --priority p0 --note "Blocks the launch"
qagaze triage 826cc1b85e54 --severity minor      # replaces the agent's; "none" gives it back
```

It's saved in the bug's ledger file, so it holds for every later run. The report and `qagaze bugs` sort by it.
If your severity changes what the verdict should be, `qagaze report` says so and the agent updates it.

**Recall.** The agent never reads `knowledge/` whole. Before building or judging a flow it runs
`qagaze recall <flow>` (or `--route /settings`, `--files src/api/cart.ts`, or `--changed` for "QA
this branch": the flows tied to the files changed since `main`). That prints one short brief, at most
`knowledge.recallLines` (150) lines: open and regressed bugs, decisions that apply, the flow notes, the
flow's last 3 results and the top of `lessons.md`. Flows are matched by their notes' `routes:` / `files:`
first, then by the routes and paths their spec and script mention.

**Keeping it small.** After every "build scripts" the agent runs `qagaze knowledge --check`: bugs
fixed more than `archiveAfterRuns` (10) runs ago, expired decisions, notes naming files that are gone,
notes for flows that no longer exist, `lessons.md` over `lessonsMaxLines` (80) lines. `--apply` moves
the old fixed bugs to `archive/`; the agent fixes the rest by hand. `qagaze knowledge` prints counts.

## Troubleshooting

| Problem | Fix |
|---|---|
| `run` exits 3, "app did not become healthy" | read `app-start.log` in the run dir; check `app.start`, `app.healthPath`, `startTimeoutSec` |
| a flow is **skipped** | its `requires` names aren't set in `.env.qa`, the mode doesn't allow it, you switched it off, or it isn't built; `qagaze plan` says which |
| the report says "Nothing was tested" | every flow was skipped; `qagaze plan` lists why |
| the dashboard says the link is old | it was restarted, so the key changed; run `qagaze dashboard` again for the current link |
| "no Chromium found" | `npx playwright install chromium`, or install Chrome/Chromium, or set `browser.executablePath` in `qa.config.json` |
| `doctor`: "Playwright doesn't resolve" | the tool's dependencies aren't installed: run the `npm install --omit=dev --prefix …` command it prints (or `qagaze upgrade`) |
| a flow is `legacy-k6` | a k6 script from QAGaze < 0.6; say "build scripts" to rewrite it for Playwright |
| a script is `stale` | the flow changed; ask the agent to refresh it (or `qagaze stamp <id>` if the script is still right) |
| the report ends with "Not built: …" | those flows have no built script (new, `stale`, `drift`, unstamped), so the QA run skipped them. Say "build scripts" to build them. In CI, `run --strict` fails the gate on them instead. `--only <one id>` runs a single flow whatever its state |
| the report warns "scripts changed during the run" | a script or flow file changed while it ran, so the results may not come from the saved scripts; run QA again |
| a script is `drift`, or `stamp` refuses | the script's steps don't match the flow's numbered steps; `qagaze flows` lists why. One `step("N. …")` per numbered step, in order; helper steps start with `setup:` or `0.` |
| a finding comes back as **new** every run | its title changes between runs; the ledger matches by flow, category and title. Ask the agent to keep the title the same |
| `crawl` marks a page `unsettled` | it was still loading after `crawl.settleMs`; raise it if the page is just slow. An endless spinner is a finding |
| `crawl` misses pages | they're behind a sign-in (crawl is signed out), past `--depth` / `--max-pages`, or excluded: `results.json` → `crawl.skipped` says which |
| a secret shows in a screenshot | add its field to `maskSelectors`, or put `data-qa-mask` on the element in your app |
| headed run fails with "Missing X server or $DISPLAY" | set `DISPLAY` (e.g. `:0`) in your shell or `.env.qa`; on GNOME/Wayland also `XAUTHORITY=/run/user/<uid>/.mutter-Xwaylandauth.*` (QAGaze finds it when unset). Or set `browser.headed: false` |
