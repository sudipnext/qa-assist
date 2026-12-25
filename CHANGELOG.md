# Changelog

## 0.7.0 (2026-12-25)

QAGaze now works more like a QA engineer: it plans by risk, asks once how much it may change in your app, and
writes findings a developer can act on, which you can follow and steer on a local page. Its results are
stricter too: a failed check always fails the run, and a bug closes only when there's proof that it's gone.

### Coming from 0.6.0

1. **On each machine:** `qagaze upgrade`, then `qagaze install-skill`, then restart your agent. The second
   command is needed this once, because the 0.6.0 `upgrade` leaves the old agent skill in place. With npx,
   run only `npx -y github:sudipnext/qagaze install-skill`.
2. **In each repo:** `qagaze update`, and commit what it changed. Until then, flows run on the old
   `lib/qa.mjs`, and `qagaze run` warns about it. Every other clone of the repo needs `qagaze update` once as
   well; `qagaze doctor` says so.
3. **Upgrade as a team**, so that everyone's runs count by the same rules.
4. **Still have a `~/.qa-assist` folder?** `qagaze` may run from it (`readlink ~/.local/bin/qagaze` tells).
   Run `install.sh` again to get `~/.qagaze`, and only then delete the old one.

### What behaves differently

- **Runs that used to pass can fail.** A failed soft check now fails its flow, the run and the exit code.
- **Bugs stay open longer.** A bug a scripted check found closes when its own step passes again. Any other bug
  closes only when the agent looked where it was seen and lists it as fixed. Before, it was enough that a flow
  passed and the bug wasn't mentioned. (A bug from a 0.6.0 ledger always needs the agent until a 0.7.0 run has
  seen it once: the old file doesn't say which check found it.)
- **Bug ids and decisions stay.** Bugs are matched in a new way, but still found under their 0.6.0 id.
- **`flowTimeout` needs a unit** (`90s`, `10m`, `1h`). A plain number is refused.
- **Mistakes that used to be ignored are errors (exit 2):** extra arguments (`qagaze run login`), an empty
  `--only` or `--tag`, wrong values in `qa.config.json`, two flows with one id.
- **A script changed after its stamp is `edited`**, and QA runs skip it until it's stamped again. Scripts
  stamped by 0.6.0 stay valid.
- **One run at a time.** A second `run` or `crawl` in the same repo exits 2 and names the one that's going.
- **The `qa-assist` command is gone** (see [Removed](#removed)).

### Added

- **QA modes.** `mode` in `qa.config.json` is `read-only`, `standard` (default) or `full`: your one choice of
  how much QA may change. Flows say `data: read | write | setup`, and `run` skips what the mode doesn't allow.
  A read-only run lists every request that may have changed data.
- **`qagaze plan`** shows what a run would test and skip, what each flow does to data, what it needs from you
  and what nothing covers yet.
- **`qagaze dashboard`**, a local page to follow a run, read the findings, set priorities, switch flows off,
  approve the plan and message the agent. The agent reads it all with **`qagaze inbox`**.
- **`--url <base>`** on `doctor`, `plan`, `crawl` and `run` tests a copy that runs elsewhere, without editing
  the config.
- **In-depth findings:** impact, steps, expected and actual, likely cause and fix. The report groups them into
  "Fix before release" and "Polish and questions", and keeps failed checks that contradict a decision apart. It
  marks unsure ones "Needs a look" and lists what was checked.
- **`qagaze triage`** sets a bug's priority (`p0`-`p3`) or replaces the agent's severity, for every later run.
- **False positives and undo.** `qagaze decide --kind false-positive` records that a finding was wrong.
  `qagaze decisions --remove <id>` takes a decision back and gives the bug the status it had.
- **`qagaze report --draft`** writes a `judgments.json` with every step that ran, to fill in. `qagaze report`
  takes a run id.
- **`qagaze flows --disable <ids>`** and `--enable` switch flows off and on for QA runs.
- **More from the crawl.** Links to files are checked too: a dead PDF is a broken link. A slow page gets up to
  `crawl.settleMs` (default 5000) to finish loading. `--start` can be repeated, for pages no link leads to.
  `crawl.timeout` limits the whole crawl. Notes name sign-in redirects and collapsed menus. Every page over the
  budget for loading time or layout shift (LCP, CLS) is named.
- **Script options.** `expectStatus` is for an error answer a step causes on purpose, `screenshot: "screens"`
  for a tall page. Dialogs (alert, confirm, prompt) are recorded with the step.
- `app.healthPath` can be a list, for an app with a separate API. `doctor`, `plan` and `run` warn when it
  answers 404.
- `qagaze recall crawl`, recall by the pages a flow visited, and `{ts,tsx}` patterns in `files:`.
- `qagaze knowledge --check` also lists flows without `routes:` and open bugs whose flows no longer exist.
- `doctor`, `flows`, `plan` and `stamp` name the line of a syntax error in a script. `doctor` also finds a start
  command that doesn't exist and a port that something else uses.
- A key in `qa.config.json` that QAGaze doesn't know gets a warning, with the one you probably meant.
- **`PRACTICES.md`**, the QA handbook the agent follows: testing by risk, what to cover beyond the happy path,
  how to write a finding and rate it, and what to do before the app runs.

### Changed

- **A new logo.** The Q is an eye, and its tail is the pupil in the corner it looks at. The report and the dashboard have it
  too, with calmer colours, and the agent's summary is in the page's own font.
- `summary.md` compares a run with the last similar one (same kind, `--env`, URL and crawl settings), flow by
  flow, not with whatever ran before it. "Last" goes by when a run started, also for runs from other time zones.
- The same title in the same flow is the same bug, also when its step or category changed.
- A crawl takes one screenshot per screen of a tall page (at most 6). Its default exclude also covers
  `log_out`, `sign_out` and `destroy`, and it fails when no page could be crawled.
- Pages that answer 200 but show the app's "not found" page are listed as probably broken.
- Pages that scroll in an inner area, as many dashboards do, are shown in full by the crawl and by
  `screenshot: "full"`.
- Accessibility counts the **rules** broken, not every element. In `fail` mode, a step that couldn't be checked
  fails the run. The report's tile reads "Flows passed", with the steps that failed.
- Screenshots wait up to 2 s for scrolling and animations to finish. "Show password" boxes are no longer
  blacked out.
- What `maskSelectors` and `data-qa-mask` black out in a screenshot is `[MASKED]` in the recorded text too. A
  failed flow's trace still shows it; with `browser.trace: "off"` no trace is kept.
- When the app was already up although `app.start` is set, the run, the summary and the report warn that it may
  be another build.
- `qagaze upgrade` also refreshes the installed agent skill.
- `qagaze recall --changed` compares with the remote's default branch, else `main` or `master`.

### Fixed

- **A failed soft check passed the run** (`step(…, { soft: true })` and `expect.soft`). It now counts, also when
  the flow ends with `skip()`, and `qagaze report` refuses a pass whenever a step failed.
- **Secrets could stay in a run's files.** Redaction now also covers secrets from the shell and CI, values that
  are escaped, URL-encoded or in base64, file names, Playwright traces, private keys, Basic headers and more kinds
  of tokens (Stripe, Google, GitHub). `report`, `decide` and `triage` replace them in what the agent or you write,
  so they don't reach the committed bug ledger. `--env` refuses more names that sound like a secret.
- **`.env.qa` and `reports/` could be committed** from a branch that doesn't have `qagaze/` yet. Git now ignores
  them on every branch of the clone.
- **The app could stay running.** QAGaze now stops what it started however the run ends: Ctrl-C, SIGTERM, a
  closed terminal, a crash or a failed start. After a `kill -9`, the next run does it.
- **Bugs were closed without proof**, by a run with another `--env`, on another site, or that never got to the
  step. Such a run closes nothing now. A crawl doesn't close a flow's bug, nor a flow run a crawl's, and the
  report says when only another `--env` or site keeps a bug open.
- **An app under a path works.** With a base URL like `https://host/app`, health checks and the crawl stay
  under `/app`.
- **A run in which every flow was skipped looked like a pass.** It now says `NOTHING TESTED`, and can't be
  reported as one.
- A missing `await` before `step()`, a step that never ended, a page that stopped responding and an error in a
  script's own timer or event handler are reported as failures with their reason, instead of a wrong result or a
  run that hangs.
- An app that fails to start is reported at once with its exit code and last output. An app that doesn't come
  back after `restart: before` ends the run with exit 3.
- `qagaze crawl` finds links inside SVGs, follows a redirect to the app's own other address (`www.`, https),
  keeps other sites out of the evidence, and doesn't call a page broken because one image or tracker is slow.
- Text inside web components (shadow DOM) is recorded with a step. The crawl no longer waits for such a page as if
  it were empty, and spots its "not found" pages.
- A crawl no longer calls a broken page fixed when it didn't visit it, and one that runs out of time still lists
  what it found and the pages it didn't get to.
- Failed requests are counted once, not also as a console error. Downloads and requests cancelled by leaving a
  page don't count. `ignoreRequests` also covers the console error an ignored request causes.
- Errors that arrive between two steps are no longer lost: they count in the next step.
- A flow is skipped, not failed, when a name in its `requires` has no value, whether it would come from
  `.env.qa`, the shell or `--env`.
- Reporting an older run again no longer changes bugs that a later run has touched. The same bug in two places
  (a flow and the crawl, two failing checks) isn't filed under a wrong or changing id.
- **`lib/qa.mjs` stayed out of git** in repos whose `.gitignore` lists `lib/`, as the usual Python one does, and
  every flow failed for the rest of the team. `init` now writes a `qagaze/.gitignore` that keeps it in, and
  `doctor` says what to add to an older one.
- `qagaze update` no longer takes back a `qagaze/` that a teammate's newer version wrote. It says to run
  `qagaze upgrade` first.
- A page that is still empty when a step ends gets up to 2 s to show something, so a screenshot is no longer blank
  because a single-page app was still starting.
- Ctrl-C no longer shows the remaining steps as failures, and `qagaze report` says when the latest run was
  interrupted.
- `qagaze stop --all` also works while the app is starting.
- Two commands that change `knowledge/` at the same time, such as the agent's and the dashboard's, no longer
  overwrite each other.
- A file that can't be written (no permission, a full disk) is one line with a hint, not a stack trace.
- `report.html` is readable on a phone.
- Starting the app no longer opens a tab in your browser: it's started with `BROWSER=none`.

### Removed

- **The `qa-assist` command**, the old name's alias, and everything else kept for versions before 0.6: moving a
  `qa-assist/` folder, the `QA_ASSIST_*` variables, the old script headers and report markers, `legacy-k6`
  scripts and `NOTES.md`.
- If a repo still has `qa-assist/`, rename the folder to `qagaze/`, set `cli` in `qa.config.json` to `qagaze`,
  change `qa-assist/` to `qagaze/` in the QA line of your own `AGENTS.md` or `CLAUDE.md`, run `qagaze update` and
  tell your agent "build scripts".
- Left over from the old name, to delete by hand: `~/.local/bin/qa-assist` and the `qa-assist` folder in your
  agents' `skills/`.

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
