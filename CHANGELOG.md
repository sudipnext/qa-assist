# Changelog

## Unreleased

### QA like a QA engineer

- **`PRACTICES.md`**, a QA handbook the agent follows (managed, refreshed by `qagaze update`): test by
  risk, the kinds of QA pass, what to cover in a feature beyond the happy path (inputs and edges, wrong
  input, permissions, reload/back/double submit, persistence, empty states, failures, phone layout,
  keyboard use), oracles, how to write a finding, severity examples, flaky vs real, a release checklist,
  and what to do before the app runs. `knowledge/app.md` becomes the coverage map (the test plan).
- **QA modes**: `qa.config.json` `mode` is `read-only`, `standard` (default) or `full`, the user's one
  choice of how much QA may change. Flows declare `data: read | write | setup` (default `write`) and
  `qagaze run` skips the flows the mode doesn't allow (`--mode` for one run). `full` is the only mode that
  signs up test accounts or seeds/resets a local database, and warns on a URL that isn't local. The
  playbook spells out the rules for accounts and databases.
- **Switch flows off**: `qagaze flows --disable <ids> [--reason "…"]` / `--enable <ids>` (`disabled` in
  `qa.config.json`). QA runs skip them and the plan, summary and report say so.
- **`qagaze plan`**: what a run would test and skip, in which mode, what each flow does to data, what it
  needs from you (.env.qa names, a mode, a running app) and the coverage map's gaps. The agent shows it
  before the first run and whenever the mode, URL or flow set changes.
- **No app to test**: `--url <base>` on `doctor`, `plan`, `crawl` and `run` tests a copy the user runs
  (their localhost, a preview, staging) without editing the config; QAGaze then starts nothing. The
  playbook's new section F: check whether the app can run here, and if not, ask once for a URL and
  meanwhile write the test plan, draft flows and review the branch for risk.
- **In-depth reports**: findings may carry `impact`, `repro`, `expected`, `actual`, `cause`, `fix` and
  `confidence`; `qagaze report` warns when a blocker or major lacks impact, expected or actual. The
  report groups findings into "Fix before release" and "Polish and questions", folds the analysis with
  every screenshot under each finding, marks low-confidence findings "Needs a look", and shows a
  `checklist` ("What was checked": pass, issue, fail, not tested).
- **False positives**: `qagaze decide --kind false-positive` records that a finding was wrong; it's
  suppressed in later runs like `intended`, and the agent writes down what it misread. Each finding in
  the report shows how to mark it. `qagaze decisions --remove <id>` takes a decision back and reopens the
  bug it closed.
- **`qagaze triage`** sets a bug's priority (`p0`-`p3`) or replaces the agent's severity, with a note. It's
  kept in the ledger file, survives later runs, sorts the report and `qagaze bugs`, and `qagaze report`
  accepts a verdict that follows the person's severity instead of the agent's.
- **`qagaze dashboard`**, a local page to follow QA and steer it: the plan and mode, a live run with each
  screenshot as it's taken, findings with their evidence, and buttons for all of the above, plus messages to
  the agent. It listens on 127.0.0.1 only and needs the key in the link it prints; each action runs the CLI's
  own command. **`qagaze inbox`** tells the agent what the user did or asked there.

### Crawl

- `qagaze crawl` waits for pages that still look unfinished (an empty main area, a spinner or skeleton,
  "Loading…", a DOM that keeps changing), up to `crawl.settleMs` (default 5000, `0` = don't wait), so a
  slow page's LCP, late layout shifts and late content are caught. Pages that are ready aren't slowed down.
  One that never finishes is marked `unsettled` in the report.

### Fixed

- A run in which every flow was skipped looked like a pass. The run, `summary.md` and `report.html` now say
  that nothing was tested, and `qagaze report` refuses a pass for it.
- Reporting an older run again could reopen a bug fixed since, count it twice or mark a regressed bug fixed.
  Bugs a later run has touched are now left alone.
- `qagaze doctor --url` no longer fails on flows with `restart: before` (they're skipped for that run), and
  a broken `qa.config.json` is a clear usage error (exit 2) in every command.

## 0.6.0

### Renamed to QAGaze

qa-assist is now **QAGaze** (said "Q-A gaze"), with the tagline *Nothing ships unseen.* The name says
what the tool does: an agent that looks at every screen before it ships.

What changed:

- The package and command are `qagaze`; the GitHub repo is `sudipnext/qagaze` (the old URL redirects).
  `install.sh` clones to `~/.qagaze` (an existing `~/.qa-assist` clone is updated where it is), links
  `qagaze` into `~/.local/bin` and removes its own old `qa-assist` link.
- The folder in your repo is `qagaze/` instead of `qa-assist/`. `qagaze update` moves it (`git mv` when
  it's tracked), repoints the line in your `AGENTS.md` / `CLAUDE.md` and the `cli` in `qa.config.json`.
  Every other command stops with that hint until the folder has moved.
- Scripts are stamped `// qagaze flow:` and the version file is `.qagaze-version`. The old forms are
  still read, so nothing needs restamping.
- The agent skill is `skills/qagaze` (name `qagaze`); `qagaze install-skill` replaces an installed
  `qa-assist` skill.
- Reports carry the new mark: `report.html` has it in the header and as the favicon. Brand assets
  (mark, wordmarks, social preview) and their rules are in `docs/brand/`.
- The README, guide, playbook, skill and templates use the new name.

What stays the same: `.env.qa`, `qa.config.json` and its keys, the `QA_*` variables (`QA_HEADED`,
`QA_REUSE_*`…), flows, scripts, the runtime API, `knowledge/` and the run layout.

**Migrating:** in each repo, run `npx -y github:sudipnext/qagaze update` (or rerun `install.sh`, then
`qagaze update`), and commit the move. Then `qagaze install-skill` to swap the agent skill. The
`qa-assist` command still works in 0.6: it prints a notice and runs `qagaze`. **The alias is removed
in 0.7.**

Three themes: a new engine (Playwright), checks that need no scripts (crawl, accessibility, budgets), and
a knowledge store so QA remembers what it found and what the team decided.

### Engine

**Playwright engine.** Flow scripts run on Playwright instead of k6 browser. k6 browser's page API
was close to Playwright's but not the same: no `setInputFiles`, no download events, no trace viewer,
its own polling `expect`, and a separate k6 binary to install. Now the page, the locators and `expect`
are Playwright's own, so what an agent knows about Playwright applies as is, and QAGaze needs only
Node and a Chromium.

- Scripts are `scripts/<id>.flow.mjs` and import `../lib/qa.mjs` (runtime 1.0.0). The flow's time limit
  goes in `flow(title, fn, { timeout })`; `flowOptions` and `export const options` are gone.
- `qagaze run` runs each flow under the QAGaze harness (`src/harness.mjs`) in its own Chromium
  and browser context. Each flow's own output goes to `logs/<flow>.log` in the run dir.
- Runtime: Playwright's `expect` (web-first assertions, plain-value matchers, `expect.soft`,
  `expect.poll`; default timeout 10 s). `upload()` uses `setInputFiles`. New `download(name, action)`
  saves a real browser download into `artifacts/<flow>/`. `artifact()` and `api.*` use the browser
  context's `request`, sharing its cookies.
- A flow that failed keeps its Playwright trace in `traces/<flow>.zip` (`npx playwright show-trace`).
- Browser: `browser.executablePath`, else Playwright's Chromium, else a system Chrome/Chromium.
  `doctor` checks Node, Playwright and the browser instead of k6. `install.sh` installs Playwright
  (pinned) and its Chromium; `qagaze upgrade` runs `npm install` after `git pull`.
- Load mode is removed: no `run --load`, `--vus`, `--duration` or `load` config block.
- Playbook, skill, guide, README and the flow template describe the Playwright scripts, the runtime
  API, and using the trace to diagnose a failure.

**Migrating from 0.5**
- Run `qagaze update` in each repo: it installs `lib/qa.mjs` and removes the k6 runtime `lib/qa.js`
  (`doctor` warns while it's still there).
- Old k6 scripts (`scripts/<id>.k6.js`) show as `legacy-k6` in `qagaze flows`. A QA run skips them
  as `k6 script, rebuild for Playwright` (listed under Not built; `--strict` fails them), `--only` on one
  refuses (exit 2), and `stamp` refuses with how to rewrite it. Say "build scripts" and the agent
  rewrites them as `.flow.mjs`: mostly mechanical, the same steps and locators. When both files exist,
  the `.flow.mjs` is used and the `.k6.js` is ignored (`flows` and `doctor` say so).
- A `load` block in `qa.config.json` is ignored now; delete it if you like. k6 itself is no longer needed.

### Crawl, accessibility, budgets

Checks that need no script: a crawl of every page, and accessibility and performance evidence on every
step of every flow.

- **`qagaze crawl`** visits every same-origin page reachable from the start page, breadth-first and
  signed out, through the same harness as `run`: one step and screenshot per page, a normal run dir
  (`run.kind: "crawl"`) with a `crawl` section (pages, broken links with the page that links to them,
  external and skipped links), shown as tables in `summary.md`, `review.md` and `report.html`. Options
  `--start`, `--depth` (3), `--max-pages` (50), repeatable `--include` / `--exclude` regexes (the
  default exclude skips logout and delete links; `--exclude` replaces it), defaults in `qa.config.json`
  `crawl`. The gate fails on a page that answers >= 400 or doesn't load, and on an uncaught page error;
  console errors and failed sub-requests are listed. `run` results now carry `run.kind: "run"`.
- **Accessibility:** axe-core 4.14.1 (pinned) checks the page after every step. `checks.a11y` is `warn`
  (the default), `fail` or `off`; `checks.a11yImpact` (`serious`) sets the lowest impact that counts.
  Violations are recorded under the step that first showed them; `step(name, fn, { a11y: false })`
  skips one step.
- **Page budgets:** `budgets.consoleErrors` (0), `failedRequests` (0), `lcpMs` (2500) and `cls` (0.1),
  each `{ max, mode }` with mode `warn` (default), `fail` or `off`. Steps record LCP and CLS (`vitals`);
  each breach names the step with the worst value. A flow's front matter `budgets:` overrides them.
- `results.json`: per-flow `a11y` and `budgets`, `gate.checks.a11y` (`{ mode, count, failed }`) and
  `gate.checks.budgets` (also `failing`), `run.checks` and `run.budgets`. Crawl runs get both too.
- The playbook judges violations and breaches like console errors (findings with category
  `accessibility` / `performance`), and crawls once at setup, then only on request ("crawl", "check
  every page").
- The test fixture app has switchable planted bugs (`FIXTURE_BUGS=broken-link,console-error,…`) and a
  multi-page site, which the tests use for crawl, accessibility and budgets.

**Migrating:** nothing to do. `qagaze update` brings the new `AGENTS.md`; add `checks` and
`budgets` to `qa.config.json` only to change the defaults. Both default to `warn`, so no gate that
passed on 0.5 fails on 0.6 because of them. To make one fail the gate, set its mode to `fail`.

### Knowledge store

`qagaze/knowledge/` replaces `NOTES.md`: committed with the repo, written by the agent, reviewed in
PRs.

- **Bug ledger** (`knowledge/bugs/<fingerprint>.md`): `qagaze report` files each validated run's
  findings (not test bugs or environment problems) by a fingerprint of flow, category and title (the
  step and error for a failed check). It prints `bug ledger: n new · n recurring · n regressed · n fixed
  since last run`; findings in `report.html` show *New*, *Recurring ×n* or *Regressed*, and a *Fixed
  since last run* box lists what went away. QAGaze owns the front matter (status, severity, flows,
  first and last seen, times seen, fixed in) and the `## Evidence` list; the agent fills `## Repro` and
  `## Root cause`. Re-reporting a run doesn't count it twice (`<run>/ledger.json`); runs that aren't
  frozen don't touch the ledger. `qagaze bugs` lists it.
- **Decisions** (`qagaze decide`, `knowledge/decisions/`): `--kind intended | ignore | accept-until
  --expires <date>` for one bug (fingerprint or `<run>:<finding id>`) or a class (`--title` / `--url`
  regex). Matching findings move to *Accepted by decisions* and stop counting; failed checks are never
  suppressed. `qagaze decisions` lists them, expired ones under *Decisions to review*. `report.md`
  gets a ledger block and a decisions block.
- **Recall** (`qagaze recall <flow…> | --route | --files | --changed [--base main]`): one Markdown
  brief, at most `knowledge.recallLines` (150) lines: open and regressed bugs, decisions that apply,
  the flow's notes (`knowledge/flows/<id>.md`, matched by front matter `routes:` / `files:`), its last 3
  results and the top of `lessons.md`. `--json` for the full data.
- **`qagaze knowledge [--check [--apply]]`**: counts, then what to tidy (bugs fixed more than
  `archiveAfterRuns` (10) runs ago, expired or invalid decisions, notes naming missing files or flows,
  `lessons.md` over `lessonsMaxLines` (80), a leftover `NOTES.md`). `--apply` moves the old fixed bugs to
  `knowledge/archive/`; an archived bug found again comes back as regressed.
- The playbook: recall before building or judging a flow, never read `knowledge/` whole, fill Repro /
  Root cause for new bugs, record decisions as soon as the user rules on a finding, end every "build
  scripts" with `knowledge --check`.

**Migrating:** run `qagaze update`. It adds the missing `knowledge/` files (`flows/`, `lessons.md`,
`app.md`) and moves `NOTES.md` to `knowledge/lessons.md`; when `lessons.md` already exists it leaves
both and warns, so merge them by hand. `init --force` never overwrites `knowledge/`. Commit
`knowledge/`. The `knowledge` block in `qa.config.json` is optional.

## 0.5.0

Building the scripts and running QA are two separate phases, started by two user commands. **"build
scripts"** / "build <flow>": the agent reads the app, writes, watches, fixes and stamps scripts (new
flows, `stale` or `drift` ones, a script the user says broke). **"run QA"** / "start QA" once set up: it
runs the built scripts and reports; it never builds or fixes anything and asks nothing mid-run, so
later runs are fast and their results can't be "fixed" mid-run. First-time setup still builds the
approved set once.

- A QA run (no `--only`, or `--only` with several ids) goes ahead with the built (`ok`) flows and skips
  the rest: `missing-script`, `unstamped`, `drift` and `no-spec` with reason `not built`, `stale` with
  `spec changed, rebuild`. It never refuses, and exits non-zero only on real failures. `--strict` makes
  unbuilt flows fail the gate (for CI). `--only <one id>` runs that flow whatever its state, for
  building a script. `results.json` → `run.notBuilt` lists the skipped ids and `gate.unbuilt` counts
  them.
- `run`, `summary.md`, `review.md`, `report.html` and `qa-assist report` end with one line when flows
  were skipped as unbuilt: `Not built: <ids>. Say "build scripts" to build them.`
- `results.json` → `run.scripts` records the hash of every selected script and flow spec, checked again
  when the run ends. `run.frozen` is `true` when every flow that ran was built and none of those files
  changed during the run; otherwise `run.changedDuringRun` / `run.unbuilt` say why, and `run`,
  `summary.md`, `report.html` and `qa-assist report` warn ("scripts changed during the run").
- Timing: `run.timing` (total, app start, restarts, each flow) and a wall-clock line at the end of
  `run`, in `summary.md` and in `report.html`.
- Playbook, skill, guide and README: section C is "Build scripts" (watch, `--fail-fast`, fix and rerun
  live there). Section D, "Running QA", runs frozen scripts: one run, no `--fail-fast`, no script edits,
  no reruns to get a pass. A failure that is the script's fault, or a passed flow that isn't the spec's
  journey (intent review "no"), is triaged `test-bug` and listed as "needs rebuild", for the next
  "build scripts".

**Building is cheap**, because paid flows cost real money:
- `qa-assist run --env KEY=VALUE` (repeatable) passes extra env vars to the k6 scripts (`__ENV`) and
  records them in `results.json` → `run.env`. Keys that look like secrets (`KEY`, `TOKEN`, `SECRET`,
  `PASSWORD` in the name) and the runner's own (`QA_*`, `K6_*`) are refused: secrets stay in `.env.qa`.
- `--env QA_REUSE_<THING>=<id>` is a build-only reuse switch: only with `--only <one id>` (a QA run
  refuses it). The run gets `run.reuse: true`, is never `frozen`, and `run`, `summary.md`, `report.html`
  and `qa-assist report` label it "build run (reused state)".
- Runtime (`lib/qa.js` 0.3.0): `step(name, fn, { skip: reason })` records the step as skipped without
  running it and the flow goes on (the steps that create the reused item). `skip()` still skips the
  whole flow.
- Playbook section C, skill, guide, README and the flow template: read the repo before the first run
  (step → element map in the script header), reuse costly state while fixing later steps, at most 3
  runs per paid/expensive flow that recreate it (the final recorded run included), and the final
  recorded run goes from the start without a reuse switch. `--fail-fast` also ends a flow at a failed
  soft step, so leave it off once a soft step fails on a known app bug.

## 0.4.0

Flows are whole journeys, you can watch a run as it happens, and scripts have to follow the flow spec.

**End-to-end flows**
- A flow is one whole user journey, start to finish. The playbook, skill and docs say so, and the agent
  proposes merging flows that share state ("open the newest X") in its one flow-set message.
- Front matter `after: [<id>]`: run order follows it (ties by id); a flow is skipped with
  `after <id> failed` when one it depends on didn't pass. Cycles and unknown ids are clear errors.
- `restart: before`: restart the app before a flow (`app.restart`, or `app.stop` + `app.start`) and record
  it in the summary.
- `timeout:` per flow, overriding `flowTimeout`.

**Live watch**
- `run` prints one line per finished step and keeps `<run>/live.md` and `<run>/live.jsonl` current.
- Step screenshots are saved the moment each step ends (viewport JPEG; runtime 0.2.0).
- `qa-assist watch [run] [--follow]` and `qa-assist stop [run] [--all]`; a stopped flow is recorded as
  `stopped`, and a stopped run can't be judged a pass.
- `run --fail-fast` ends a flow at its first failed step, soft steps included.

**Scripts follow the flow spec**
- Step traceability: every numbered step under `## Steps` is exactly one script `step()` titled with the
  same number (`step("3. …")`), in order. Helper steps start with `setup:` or `0.`.
- `qa-assist stamp` refuses (exit 1) a script with missing, duplicated, out-of-order or extra steps, and
  lists them. `qa-assist flows` has a new state, `drift`, for a stamped script that no longer lines up,
  with the reasons (also in `flows --json` as `drift`).
- `results.json` gives each step its `specStep` and each flow a `trace` (spec step → script step, result,
  screenshot); `summary.md` and `review.md` show it as a table, and `report.html` shows the spec step
  under each screenshot.
- Intent review: `judgments.json` steps take `matches_spec: "yes" | "no"` with a one-line `spec_reason`.
  `qa-assist report` refuses a pass or pass-with-issues when any step is `"no"`, or when a passed flow
  has steps without `matches_spec`.
- Skill and guide: restate each spec step (action, where, observable result) before writing code; drive
  the UI the way the spec says; make every choice explicitly with exact matches and assert it; map every
  "What good looks like" / "Watch for" line to an assertion or a `note()`.

## 0.3.0

- The agent asks once at the start (one message, one "go" for the drafted flows) and finishes every flow
  on its own: it fixes and reruns its script failures before judging.
- `browser.headed` setting and `run --headless`; `doctor` checks the display for headed runs.

## 0.2.0

- Guided "start QA" conversation, the app's own env names, `qa-assist discover`.

## 0.1.0

- First release: `init`, flows and scripts, `run`, `report`, `install.sh`, `upgrade`.
