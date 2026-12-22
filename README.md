<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/qagaze-wordmark-dark.svg">
    <img src="docs/brand/qagaze-wordmark.svg" alt="QAGaze" width="360">
  </picture>
</p>

<p align="center"><strong>Nothing ships unseen.</strong></p>

**QA for teams without a QA team.** Your coding agent builds and runs Playwright flows from what you
write in plain language, crawls every page, checks accessibility and page budgets, looks at every
screenshot itself, and keeps a bug ledger and decisions that remember, so the same bug is never
"new" twice and a finding you ruled on never comes back.

> **Formerly qa-assist.** Same tool, new name (said "Q-A gaze"); the command, package and repo folder
> are now `qagaze`. To move a repo over, run `npx -y github:sudipnext/qagaze update` in it (or rerun
> the install script below, then `qagaze update`): it renames `qa-assist/` to `qagaze/` and repoints
> your `AGENTS.md` / `CLAUDE.md`. `.env.qa`, `qa.config.json` and the `QA_*` variables are unchanged.
> The old `qa-assist` command still works in 0.6 with a notice and goes away in 0.7.
> See the [CHANGELOG](CHANGELOG.md).

## What it does

You write *what* to test in plain language. Your coding
agent (Claude Code, Codex, Hermes, anything that can run commands and look at images) turns it into
[Playwright](https://playwright.dev) scripts, runs them, **looks at every
screenshot itself**, judges what it sees and writes a visual report.

Driving a browser with computer use is slow: the agent has to find every button visually, every time.
QAGaze splits the work instead:

- **The agent explores once** to write a script.
- **The script replays in seconds** on every run, headless and deterministic, with no agent in the loop.
- **The agent only judges the evidence afterwards:** screenshots, page text, console errors, failed
  requests, accessibility violations and page budgets.
- **QA remembers.** Bugs, the team's rulings on findings and the agent's notes live in
  `qagaze/knowledge/`, committed with the repo, and the agent recalls only the slice it needs.

What you get:

- **Flow scripts** on Playwright, written from plain-language flows, replayed in seconds.
- **`qagaze crawl`**: every page reachable from the start page, one screenshot each, broken links and
  page errors, with no scripts at all. The agent runs it once at setup.
- **Accessibility checks** (axe-core) after every step, and **page budgets** for console errors, failed
  requests, LCP and CLS. Both warn by default; set them to fail the gate.
- **A plan first** (`qagaze plan`): what will be tested, what each flow does to data, what's skipped and why,
  and what isn't covered yet. You pick once how much QA may change: `read-only`, `standard` or `full`.
- **Findings a developer can act on**: impact, steps, expected vs actual, likely cause and fix, with the
  screenshots, sorted into "Fix before release" and "Polish and questions", plus a checklist of what was
  checked and what wasn't.
- **A dashboard** (`qagaze dashboard`): a local page to watch a run live, approve the plan, switch flows off,
  set a finding's priority, mark a false positive and message your agent.
- **A bug ledger** (`knowledge/bugs/`): each finding is tracked across runs as new, recurring, regressed
  or fixed. **Decisions** (`qagaze decide`) record "that's intended" or "that's a false positive" once, so
  the finding stops coming back. **Recall** (`qagaze recall`) gives the agent a short brief per flow instead of the
  whole store.

No separate LLM API key is needed. The agent you already use is the judge.

```
 you: flows/*.md ──▶ agent: scripts/*.flow.mjs ──▶ qagaze run (Playwright, headless Chromium)
                                                     │ screenshots · console · network · artifacts · traces
                                                     ▼
                     agent: judges every screenshot, triages failures
                                                   ▼
                                  report.html + report.md + verdict
```

## Who owns what

| Owner | Files (in your repo's `qagaze/`) |
|---|---|
| **You** | `flows/*.md`: what to test and what good looks like · `qa.config.json` · `.env.qa` · `fixtures/` |
| **Agent** | `scripts/*.flow.mjs` (generated from flows) · each run's `judgments.json` and `report.md` |
| **Shared** | `knowledge/`: the agent writes it (flow notes, lessons, the Repro / Root cause of each bug), you review it in PRs; QAGaze owns the bug files' front matter (priorities through `qagaze triage`) and writes decisions through `qagaze decide` |
| **QAGaze** | `AGENTS.md` (the agent's playbook) · `PRACTICES.md` (how it tests, like a QA engineer) · `lib/qa.mjs` (the flow runtime) · everything else in a run dir |

Scripted checks decide pass/fail (the **gate**). The agent's judgment decides the **verdict**: pass, pass
with issues, fail or inconclusive. The CLI refuses a "pass" verdict on a red gate, so an agent can't turn a
failed check green.

## Install

Needs Node ≥ 20 and git. Playwright comes with QAGaze (pinned in `package.json`); the browser is
Playwright's Chromium, or a system Chrome/Chromium when that isn't installed.

Once per machine:

```bash
curl -fsSL https://raw.githubusercontent.com/sudipnext/qagaze/main/install.sh | sh
```

That clones the tool to `~/.qagaze`, installs Playwright there (`npm install --omit=dev`), installs
Playwright's Chromium unless it or a system Chrome/Chromium is already there, and puts a `qagaze`
command in `~/.local/bin`. The command uses Node if it can find it (including nvm installs), otherwise
Bun. It also installs the agent skill for Claude Code, Codex, Hermes and `~/.agents`. Update later with
`qagaze upgrade`.

No browser yet? `npx playwright install chromium`, or point `browser.executablePath` in
`qa.config.json` at a Chrome/Chromium you have. `qagaze doctor` says which browser it will use.

No install? Prefix any command with `npx -y github:sudipnext/qagaze` instead of `qagaze` (it
still needs a browser, as above).
Step-by-step walkthrough, including how to write flows: [docs/GUIDE.md](docs/GUIDE.md).

## Use

**Start QA** (once per repo): ask your agent *"Start QA"*. It works things out from the repo and asks you
**once**:

1. It creates `qagaze/` (`qa.config.json`, `flows/`, `scripts/`, `fixtures/`, gitignored `reports/`
   and `.env.qa`), finds your app (already running on localhost via the read-only `qagaze discover`,
   or the start command your repo documents), and drafts a few flows.
2. It runs `qagaze crawl` once (every page it can reach signed out) and sends **one** message: what
   it set up, the crawl's top findings, the drafted flows with **the plan**, and the few questions only you
   can answer: the **QA mode** (how much it may change, below), **headed or headless browser** (headless if you don't care; saved as `browser.headed`), the
   env names to copy into `.env.qa`, and anything serious (a shared or deployed environment, a paid
   provider). Reply "go" or say what to change. That one answer approves the whole flow set.
3. It **builds the scripts** (writes them, runs each one alone, fixes and reruns its own script
   failures), then **runs QA** on the frozen scripts: one run of every flow, no script edits. It judges
   every screenshot and replies with the verdict. No check-ins in between.

After that, two things to say:

- **"build scripts"** (or "build <flow>"): the agent writes, watches, fixes and stamps scripts for new
  flows, flows whose spec changed (`stale`) or drifted (`drift`), and any script you say broke.
- **"run QA"** (or "start QA"): it runs the built scripts and reports, fast. It never builds or fixes
  anything during a QA run and asks nothing mid-run. Flows without a built script are skipped and the
  report ends with `Not built: <ids>. Say "build scripts" to build them.` A script that broke because
  the app changed is reported as *needs rebuild*, for the next "build scripts".

Tell it a finding is intended, a false positive or not worth fixing and it records that with `qagaze
decide` right away; the finding moves to "Accepted by decisions" in later reports. Tell it what's urgent and
it sets the priority (`qagaze triage`), which stays with the bug. Say **"crawl"** (or "check every page") to
crawl again.

**Follow along and steer:** `qagaze dashboard` opens a local page (only on your machine, with a key in its
link) with the plan, the live run and the findings. What you click there is applied at once with the same
commands; what you write there reaches the agent at its next turn.

**How much QA may change** is one setting, `mode` in `qa.config.json`:

| Mode | QA may |
|---|---|
| `read-only` | browse, and sign in with accounts you gave; nothing created, changed or deleted |
| `standard` (default) | also create, change and delete its own test data through the app, and clean up |
| `full` | also sign up test accounts, and seed or reset a local database with your repo's own dev tools |

Each flow says what it does (`data: read`, `write` or `setup` in its front matter; `write` when it doesn't
say) and `qagaze run` skips the flows the mode doesn't allow.

**App runs somewhere else?** `--url <base>` on `doctor`, `plan`, `crawl` and `run` tests that copy (your own
localhost, a preview, staging) without changing the config; QAGaze then starts and stops nothing. When the
app can't run where the agent is, it asks you once for such a URL and writes the test plan meanwhile.

It only asks for what only you can do (secrets, a manual sign-in or 2FA) or what's hard to undo
(deleting real data, testing production or a shared environment, spending money). It never tests
production.

**Env:** create `qagaze/.env.qa` (gitignored) and copy into it the variables the tests need from your
app's existing env file, keeping the names your app already uses. The agent tells you which names; it
only uses that file and never reads its values (or your other env files).

Or set it up by hand:

```bash
qagaze init --link-agents
```

**Say what to test**: write `qagaze/flows/<id>.md` (or `qagaze new <id>`), or describe it in chat:
the agent drafts the flow, scripts and runs it, and shows you the flow so you can correct it:

```markdown
---
id: checkout
title: Guest can buy one item
tags: [core]
requires: [STRIPE_TEST_CARD]
data: write
---
## Steps
1. Open a product, add it to the cart
2. Check out as a guest with STRIPE_TEST_CARD
## What good looks like
- An order confirmation with an order number
## Watch for
- Totals that don't add up, the card form overlapping on narrow screens
```

**Run QA**: *"Start QA"*, *"QA this branch"*, *"QA only checkout"*. The agent follows
`qagaze/AGENTS.md`: it writes scripts for new or changed flows, runs them, judges every screenshot,
triages failures, writes `judgments.json`, builds the report and replies with the verdict and the path to
`report.html`.

Commit `qagaze/` (flows, scripts, config, lib, AGENTS.md, PRACTICES.md, knowledge/) so teammates and CI share it. `reports/` and
`.env.qa` are gitignored.

## What a script looks like

The agent writes these, so you don't have to:

```js
// qagaze flow: login spec:6c4af0f9a754   ← ties the script to the flow version (stale if the flow changes)
import { flow, step, expect, env } from "../lib/qa.mjs";

export default flow("User signs in", async ({ page }) => {
  await step("1. Sign in with TEST_EMAIL / TEST_PASSWORD", async () => {   // ← step 1 of the flow
    await page.goto(env.url("/login"));
    await page.getByLabel("Email").fill(env.require("TEST_EMAIL"));
    await page.getByLabel("Password").fill(env.require("TEST_PASSWORD"));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/dashboard/);
  }, { expect: "Dashboard with the user's name in the header, no error toast" });
}, { timeout: "2m" });
```

`expect` is Playwright's own (web-first assertions, `expect.soft`, `expect.poll`), and `page` is a real
Playwright page. Every `step()` saves a screenshot as soon as it ends (the viewport as a JPEG, `NN-<step>.jpg` or
`NN-<step>-FAILED.jpg`; `screenshot: "full"` for the whole page), with password and key fields blacked
out. It also records the URL, title, visible text, console errors, failed requests and timing. A flow that
failed keeps its Playwright trace (`traces/<flow>.zip`; open it with `npx playwright show-trace`). The
full helper reference is in
[`templates/qagaze/AGENTS.md`](templates/qagaze/AGENTS.md).

**Scripts follow the flow.** Each numbered flow step is exactly one `step()` titled with the same number
(`"3. …"`), in the same order; helper steps the flow doesn't describe start with `setup:` or `0.`.
`qagaze stamp` refuses a script with missing, duplicated, out-of-order or extra steps, and
`qagaze flows` shows `drift` when a stamped script stops lining up. The agent writes the script from
the flow's intent (the user action, where it happens, the visible result that proves it), drives the UI
the way the flow says, makes every choice explicitly and asserts it. After a pass it walks the step
screenshots beside the flow's steps (`summary.md` and `review.md` list them side by side) and records
`matches_spec: yes/no` per step; `qagaze report` refuses a Pass with any `no`.

## CLI

| Command | |
|---|---|
| `qagaze init [--link-agents]` | create `qagaze/` (config, playbook, runtime, flow template) |
| `qagaze new <id>` | new flow from the template |
| `qagaze flows` | flows in run order, their script state (ok / missing-script / stale / unstamped / drift / legacy-k6), what they do to data and `after` / `restart` / `timeout`; for `drift`, why |
| `qagaze flows --disable <ids> [--reason "…"]` / `--enable <ids>` | switch flows off and on for QA runs |
| `qagaze stamp <id…> \| --all` | mark scripts as written from the current flow; refuses (exit 1, listing why) when the script's steps don't match the flow's numbered steps |
| `qagaze discover [--json] [--ports 3000,8080]` | read-only: local ports that answer HTTP, with status, page title and server header |
| `qagaze doctor [--url base]` | Node, Playwright, the browser it will use, config, `.env.qa` key names (never values), app, flows |
| `qagaze plan [--only ids] [--tag t] [--mode m] [--url base] [--build] [--json]` | what a run would test and skip, in which mode, what each flow does to data, what it needs from you and what isn't covered yet; runs nothing |
| `qagaze run [--only ids] [--tag t] [--headed \| --headless] [--fail-fast] [--strict] [--env K=V]… [--mode m] [--url base] [--skip-start] [--keep-app]` | start the app if needed, run every selected script in `after` order (a failure doesn't stop the rest; it skips the flows that come `after` it), print one line per finished step and the wall-clock time per flow and in total, collect evidence. A QA run (no `--only`, or several ids) runs the built (`ok`) flows and skips the rest as `not built` (`stale`: `spec changed, rebuild`), ending with a `Not built: …` line; it exits non-zero only on real failures, or with `--strict` (CI) on unbuilt flows too. `--only <one id>` runs that flow whatever its state (building a script). `--fail-fast` ends a flow at its first failed step, soft steps included. `--env KEY=VALUE` (repeatable) passes an id to the scripts' env (`env.get`) and records it (keys with KEY/TOKEN/SECRET/PASSWORD, and `QA_*` other than `QA_REUSE_*`, are refused); `--env QA_REUSE_<THING>=<id>` is a build-only reuse switch, only with `--only <one id>`, and labels the run "build run (reused state)", never frozen |
| `qagaze watch [run-dir\|latest] [--follow]` | what a run is doing now (`live.md`); `--follow` prints each step as it ends, with its screenshot path, until the run ends. Exit 0 finished, 1 still running |
| `qagaze stop [run-dir\|latest] [--all]` | stop the running flow and its browser; it's recorded as `stopped` (not failed) and the flows `after` it are skipped. `--all` also skips the flows not started yet |
| `qagaze crawl [--start /] [--depth 3] [--max-pages 50] [--include re]… [--exclude re]… [--url base]` | visit every same-origin page reachable from the start page (breadth-first, signed out), one step and screenshot per page; fails the gate on broken links (>= 400, didn't load) and uncaught page errors. Waits up to `crawl.settleMs` (5000) for pages that still look unfinished. A normal run dir with a `crawl` section; `report`, `watch`, `stop` work on it |
| `qagaze report [run-dir]` | validate the agent's `judgments.json` (no Pass with a `matches_spec: "no"` step, or an unreviewed passed flow), rebuild `report.html`, update the bug ledger (`n new · n recurring · n regressed · n fixed since last run`) and apply decisions; warns when scripts changed during the run, and ends with the `Not built: …` line when the run skipped unbuilt flows |
| `qagaze bugs [--status open,regressed] [--json]` | the bug ledger, one line per bug: fingerprint, status, severity, title, flows, times seen |
| `qagaze decide <fingerprint \| run:finding> --kind intended\|ignore\|false-positive\|accept-until --reason "…" [--expires YYYY-MM-DD]` | record a ruling on a finding (or `--title <re>` / `--url <re>` for a class of them) in `knowledge/decisions/`; matching findings stop counting, failed checks are never suppressed |
| `qagaze decisions [--remove <id>]` | list the decisions, expired ones flagged for review; `--remove` takes one back and reopens the bug it closed |
| `qagaze triage <fingerprint \| run:finding> [--priority p0\|p1\|p2\|p3\|none] [--severity s\|none] [--note "…"]` | the team's call on a bug: its priority, or a severity that replaces the agent's in every later report |
| `qagaze dashboard [--port 4477] [--stop]` | a local page to follow QA live and steer it (127.0.0.1 only; open the link it prints) |
| `qagaze inbox [--all] [--peek] [--json]` | for the agent: what you did or asked in the dashboard since it last looked |
| `qagaze recall <flow…> \| --route <path> \| --files <paths> \| --changed [--base main]` | a short Markdown brief (default at most 150 lines) for those flows: open bugs, decisions that apply, flow notes, last 3 results, the top of `lessons.md` |
| `qagaze knowledge [--check [--apply]]` | counts for the knowledge store; `--check` lists what to tidy (old fixed bugs, expired decisions, stale notes, a long `lessons.md`), `--apply` archives the old fixed bugs |
| `qagaze update` | refresh the files QAGaze owns in this repo (`lib/qa.mjs`, `AGENTS.md`, `PRACTICES.md`, `flows/_template.md`); removes the old k6 runtime `lib/qa.js`; adds missing `knowledge/` files and moves `NOTES.md` to `knowledge/lessons.md` |
| `qagaze upgrade` | update the installed tool (`git pull` and `npm install` in `~/.qagaze`) |
| `qagaze install-skill [--agent claude,codex,hermes,agents] [--project]` | install the agent skill |

`run` and `crawl` exit codes: `0` all scripted checks passed · `1` a check failed or a flow was stopped · `2` usage/config · `3` the app didn't come up.

**Accessibility and budgets.** After every step (crawl pages included), axe-core checks the page, and the
step records Largest Contentful Paint and Cumulative Layout Shift. `qa.config.json`:

```json
"checks": { "a11y": "warn", "a11yImpact": "serious" },
"budgets": {
  "consoleErrors": { "max": 0, "mode": "warn" },
  "failedRequests": { "max": 0, "mode": "warn" },
  "lcpMs": { "max": 2500, "mode": "warn" },
  "cls": { "max": 0.1, "mode": "warn" }
}
```

`warn` lists violations and breaches in the report; `fail` makes them fail the gate; `off` skips them. A
flow can override budgets in its front matter (`budgets:` then indented `lcpMs: 4000 fail`), and a step
can skip the axe check with `step(name, fn, { a11y: false })`. Details: [docs/GUIDE.md](docs/GUIDE.md).

**Headed or headless.** `browser.headed` in `qa.config.json` (default `false`) sets it for every run; the
agent asks once when it sets QA up and saves your answer. `run --headed` / `--headless` override it for one
run, and so does `QA_HEADED=1` / `QA_HEADED=0` in your shell or `.env.qa`. Headed on Linux needs a display: `qagaze doctor` warns when `DISPLAY` is unset, and on
GNOME/Wayland it finds the Xwayland auth file (`/run/user/<uid>/.mutter-Xwaylandauth.*`) and passes it as
`XAUTHORITY` when that isn't set.

**End-to-end flows.** A flow is one whole user journey, start to finish (set up → create → check → export
→ verify the files), not a chain of small flows that look for "the newest X" an earlier one left behind.
When a journey can't fit one time limit, split it and chain the parts with front matter:

```yaml
after: [deck-create]   # run after these flows; skipped ("after deck-create failed") if one didn't pass
restart: before        # restart the app before this flow (e.g. to prove saved settings survive it)
timeout: 25m           # this flow's time limit; default qa.config.json flowTimeout
```

`run` orders flows by `after` (ties by id) and stops with a clear error on a cycle or an unknown id.
`restart: before` uses `app.restart` from `qa.config.json` (e.g. `docker compose restart web`) or, when
that's empty, `app.stop` then `app.start`; it waits for `app.healthPath` and records `restarted app before
<id> (Ns)` in the run summary.

**Build scripts, then run QA.** Building a script (write it, run it alone with `--only <id>`, watch, fix,
`stamp`, rerun) happens only when you say "build scripts". A QA run runs the built scripts
(`ok` in `qagaze flows`) once, without edits, and skips the rest. `results.json` records the script
and flow hashes it used and `frozen: true` when every flow that ran was built and none changed during
the run; otherwise `summary.md`, `report.html` and `qagaze report` warn. `run.notBuilt` lists the
skipped unbuilt flows. `run.timing` has the wall-clock time per flow and in total.

**Building paid flows cheaply.** The agent reads the repo before the first run (a step → element map in
the script header), and once a run has made the costly item (a generated deck, an upload) it fixes later
steps against it: `qagaze run --only <id> --env QA_REUSE_DECK=<id>` skips the steps that create it
(`step(name, fn, { skip: reason })`) and a `setup:` step opens the existing item. `results.json` records
`run.env` and `run.reuse: true`; such a run is labelled "build run (reused state)" and is never frozen.
At most 3 runs per paid flow recreate the costly state, the final recorded run included; that final run
goes from the start without the switch, and a QA run refuses `QA_REUSE_*`.

**Watching a run.** While a flow runs, `run` prints a line per finished step (`  ✓ 03 open settings 2.1s`
/ `  ✗ 05 save 3.0s  <error>`) and keeps `<run>/live.md` (flow, step, elapsed, last failure, newest
screenshot) and `<run>/live.jsonl` (every event as it happens) current. The agent runs a script it's
still building in the background with `--fail-fast`, follows it with `qagaze watch latest --follow`, looks
at each step screenshot as it appears and, when the script is wrong, runs `qagaze stop latest`, fixes
it and reruns that flow, instead of waiting for the whole run (or a paid flow) to finish.

## A run dir

`qagaze/reports/runs/<date>-<sha>/` (`reports/latest` points at the newest):

| File | |
|---|---|
| `report.html` | the visual report: verdict, findings with their analysis and evidence, what was checked, screenshot strip per flow (click to enlarge), failed requests |
| `review.md` | the agent's judging worksheet: each flow's numbered steps beside the script steps, then one entry per step |
| `results.json` | every fact the CLI recorded |
| `live.md`, `live.jsonl` | the run as it happens: current state, and every event (step start/end, notes, failures) |
| `summary.md` | short overview: flows, wall-clock time per flow and in total, each numbered flow step beside its script step, result and screenshot, accessibility violations and budget breaches, and what's new or fixed since the last run |
| `ledger.json` | how `qagaze report` filed this run's findings in the bug ledger (so a second `report` doesn't count them twice) |
| `judgments.json`, `report.md` | written by the agent |
| `screens/`, `artifacts/`, `traces/`, `logs/`, `app.log` | evidence: step screenshots, downloaded files, a Playwright trace per flow that failed, each flow's own output |

Secrets from `.env.qa`, plus common token shapes, are redacted from every text file in the run dir.
Screenshots are masked before they're taken.

## Known limits

- Chromium only (Playwright's, a system Chrome/Chromium, or `browser.executablePath`).
- Flow scripts run under QAGaze's harness, not Playwright's test runner: no `test()` blocks or
  fixtures, and no `toHaveScreenshot` / `toMatchAriaSnapshot`. Step screenshots are judged by the agent.
- Traces are kept only for flows that failed; there's no video.

## The knowledge store

`qagaze/knowledge/` is committed with the repo and reviewed in PRs like code:

| Path | |
|---|---|
| `bugs/<fingerprint>.md` | one file per bug. QAGaze writes the front matter (status, severity, priority, flows, first and last seen, times seen, fixed in) and the `## Evidence` list; the agent writes `## Repro` and `## Root cause` |
| `decisions/<slug>.md` | rulings from `qagaze decide`: `intended`, `ignore`, `false-positive`, or `accept-until` a date |
| `flows/<id>.md` | the agent's notes for one flow; front matter `routes:` and `files:` tie it to the app for `recall` |
| `lessons.md`, `app.md` | lessons for every flow; the app's features, their risk and which flows cover them (the test plan) |
| `archive/` | fixed bugs moved out by `qagaze knowledge --check --apply` |

A finding is matched across runs by a fingerprint (flow, category, and the title, or the failed step and
its error), so the ledger tells new from recurring, regressed (fixed, then seen again) and fixed. The
`knowledge` block in `qa.config.json` sets `recallLines` (150), `recallLessons` (30), `archiveAfterRuns`
(10) and `lessonsMaxLines` (80).

**Upgrading from 0.5 (k6).** Scripts written for k6 (`scripts/<id>.k6.js`) show as `legacy-k6` in
`qagaze flows`; a QA run skips them as `k6 script, rebuild for Playwright`. Say "build scripts" and
the agent rewrites them as `scripts/<id>.flow.mjs` (mostly mechanical). `qagaze update` installs
`lib/qa.mjs` and removes the k6 runtime `lib/qa.js`; it also adds the `knowledge/` files and moves
`NOTES.md` to `knowledge/lessons.md` (when `lessons.md` already exists it keeps both and warns). Load
mode (`run --load`) is gone.

## Changes

Full list: [CHANGELOG.md](CHANGELOG.md).

- **Next:** QA like a QA engineer: `PRACTICES.md`, `qagaze plan`, QA modes and `data:`, `--url`, in-depth
  findings and a checklist, false positives, `qagaze triage`, `flows --disable`, `qagaze dashboard` and
  `inbox`, and a crawl that waits for slow pages.
- **0.6.0:** Playwright replaces k6: scripts are `scripts/<id>.flow.mjs` on `lib/qa.mjs`, with
  Playwright's own `expect`, real downloads (`download()`) and file inputs, and a trace for every failed
  flow. Old k6 scripts show as `legacy-k6` until rebuilt. Load mode is gone. New `qagaze crawl`,
  accessibility checks and page budgets on every step, and the knowledge store: bug ledger, `decide`,
  `recall`, `knowledge --check`. `NOTES.md` becomes `knowledge/lessons.md`.
- **0.5.0:** two commands, "build scripts" and "run QA": a QA run runs the built scripts and skips
  unbuilt flows (`Not built: …` line; `--strict` fails the gate on them), records the script hashes and
  whether the run was `frozen`, and shows the wall-clock time per flow and in total. Building paid flows
  is cheap: `run --env QA_REUSE_<THING>=<id>` reuses costly state while fixing later steps ("build run
  (reused state)"), `step(…, { skip })`, and a 3-run cap per paid flow.
- **0.4.0:** flows are whole journeys (`after`, `restart: before`, per-flow `timeout`); watch a run live
  (`watch`, `stop`, `--fail-fast`, per-step screenshots as they happen); scripts follow the flow spec
  (one numbered `step()` per flow step, `stamp` refuses and `flows` shows `drift` otherwise, and the
  agent's intent review gates a Pass).
- **0.3.0:** the agent asks once at the start (one message, one "go" for the drafted flows) and finishes
  every flow on its own: it fixes and reruns its script failures before judging. New `browser.headed`
  setting and `run --headless`; `doctor` checks the display for headed runs.

## Develop

```bash
npm install   # Playwright (pinned); `npx playwright install chromium` if you have no Chrome/Chromium
npm test      # unit tests + runtime and end-to-end runs against test/fixtures/app (skipped without a Chromium)
```

MIT licensed.
