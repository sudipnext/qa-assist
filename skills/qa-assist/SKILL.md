---
name: qa-assist
description: "Browser QA for any web app with Playwright scripts that you write and judge. Use when the user asks to set up QA or qa-assist in a repo, to 'start QA', 'run QA', 'start doing QA', 'QA this branch', run a QA or regression pass, smoke-test or release-check a web app, to 'crawl' / 'check every page', to 'build scripts' / 'build <flow>', to add/update a QA flow, or says a QA finding is intended or can be ignored. You write Playwright flow scripts from the team's plain-language flows, run them with the qa-assist CLI, review every screenshot yourself, write the report and keep the repo's QA knowledge store (bug ledger, decisions, notes)."
---

# qa-assist

The repo's QA lives in `qa-assist/`. People write **what** to test in `qa-assist/flows/*.md`; you write the
Playwright flow scripts (`qa-assist/scripts/<id>.flow.mjs`), run them with the `qa-assist` CLI, judge
the screenshots and write the report.

Work it out yourself and ask the user as little as possible: discover from the repo, pick a sensible
default, act, and say what you chose in your next summary.

## 1. Is it set up?

Look for `qa-assist/qa.config.json` from the repo root.

- **Not there:** run `qa-assist init --link-agents` from the repo root right away. If `qa-assist` isn't on
  PATH, use `npx -y github:sudipnext/qa-assist init --link-agents`. `init` records the right command
  prefix in `qa-assist/qa.config.json` → `cli`; `--link-agents` adds a one-line pointer in the repo's
  `AGENTS.md` / `CLAUDE.md` so future sessions find the playbook. Then follow `qa-assist/AGENTS.md`
  section 0: read the repo, run `qa-assist discover` (read-only) to find a running app, fill the config,
  draft the flows, run `qa-assist doctor`, then `qa-assist crawl` once it's ready (every page reachable
  signed out, no scripts needed), and only then send the user **one** message with what you set up, the
  crawl's top findings, the drafted flows and every question left, batched: headed or headless browser (default headless,
  saved as `browser.headed` in `qa.config.json`), the env names they must copy into `.env.qa`, and
  anything serious (a shared or deployed environment, paid providers). One "go" approves it all.
- **There**: go straight to step 2.

## 2. Follow the playbook

Read `qa-assist/AGENTS.md` and follow it. It is versioned with the repo and is the source of truth:
the one opening message (section 0), setup (A), drafting flows for a single approval of the set (B),
building scripts for approved flows and fixing their failures yourself (C), and running QA on the frozen
scripts: one run → judge every screenshot → triage → `judgments.json` → `qa-assist report` →
`report.md` → reply (D), and crawling (E).

## Two commands: "build scripts" and "run QA"

Building scripts and running QA are separate, and scripts are built only when the user asks:

- **"build scripts"** / "build <flow>" → section C. All the script work happens here: read the app,
  write, run the flow alone (`qa-assist run --only <id> --fail-fast`), watch, fix,
  `qa-assist stamp <id>`, rerun. Build what's new (`missing-script`), `stale` or `drift`, and any
  script the user says broke. A `legacy-k6` flow (a `scripts/<id>.k6.js` from qa-assist < 0.6) is
  rewritten as `scripts/<id>.flow.mjs` on `lib/qa.mjs`: mostly mechanical, same steps and locators;
  then stamp it and delete the `.k6.js` file.
- **"run QA"** / "start QA" once set up → section D: run the built scripts and report. A QA run never
  builds or fixes anything and asks nothing mid-run. `qa-assist run` goes ahead with the built (`ok`)
  flows and skips the rest: `missing-script`, `unstamped`, `drift`, `no-spec` as `not built`, `stale` as
  `spec changed, rebuild`, `legacy-k6` as `k6 script, rebuild for Playwright`. It exits non-zero only
  on real failures (`--strict` makes unbuilt flows fail
  the gate, for CI). The run, `summary.md`, `report.html`, `qa-assist report` and your `report.md` end
  with one line: `Not built: <ids>. Say "build scripts" to build them.` The scripts are frozen: **one**
  run, no `--fail-fast`, no script edits, no reruns to get a pass. After it: screenshot review, triage,
  intent review and the report. Judging adds findings; it never changes a result. A failure that is the
  script's fault (the app changed, a selector out of date) is triaged `test-bug` and listed as **needs
  rebuild**; it gets rebuilt when the user says "build scripts". `results.json` records the script
  hashes and `frozen`; `qa-assist report` warns "scripts changed during the run" when a script or flow
  file changed mid-run. The run prints the wall-clock time per flow and in total.
- **First-time setup** ("start QA" on a fresh repo) still builds the approved set once (C), since there
  is nothing to run yet, then runs QA (D).
- **"crawl"** / "check every page" → `qa-assist crawl` (section E): every same-origin page reachable from
  the start page, breadth-first and signed out, one step and screenshot per page. The gate fails on
  broken links (>= 400, didn't load) and uncaught page errors. Judge it like a run. Crawl once at
  setup; after that only when the user asks.

**Judging evidence.** Every step (crawl pages too) also records axe-core accessibility violations
(`checks.a11y`) and page budgets (`budgets`: console errors, failed requests, LCP, CLS). Both warn by
default and fail the gate in `fail` mode. `review.md` lists them: triage them like console errors, as
findings with category `accessibility` or `performance` when they're real.

## The knowledge store (`qa-assist/knowledge/`)

Shared and committed: you write it, people review it in PRs; qa-assist owns the bug files' front
matter. It holds the bug ledger (`bugs/`), the user's decisions (`decisions/`), per-flow notes
(`flows/<id>.md`, front matter `routes:` / `files:`), `lessons.md` (app-wide) and `app.md`.

- **Never read `knowledge/` whole.** Before building or judging a flow, `qa-assist recall <flow…>`;
  for "QA this branch", `qa-assist recall --changed`. `qa-assist bugs` lists the ledger.
- **After `qa-assist report`** (it prints `bug ledger: n new · n recurring · n regressed · n fixed`):
  fill `## Repro` and `## Root cause` in the ledger files of **new** bugs only.
- **User says a finding is intended or ignorable:** `qa-assist decide <run>:<finding id> --kind
  intended|ignore --reason "<their words>"` right away (`accept-until --expires YYYY-MM-DD` for "fine
  for now"), rerun `qa-assist report`, and list it in your next report. No approval step.
- **Build learnings** go to `knowledge/flows/<id>.md`; one seen in a second flow moves to
  `knowledge/lessons.md`. End every "build scripts" with `qa-assist knowledge --check` and act on it.

**Build cheaply** (paid flows cost real money): read the repo before the first run and map every spec
step to its real route, component and element (aria-label, role, i18n text, dialogs and tours that pop
up), with a step → element map in the script header; runs confirm a script, they aren't how selectors
are found. Once a run has made the costly item (a generated deck, an upload), fix later steps against
it: an optional build switch `QA_REUSE_<THING>=<id>` makes the creating steps `{ skip: … }` and a
`setup:` step opens the item; run it as `qa-assist run --only <id> --env QA_REUSE_<THING>=<id>` (a
"build run (reused state)", never frozen). At most 3 runs per paid/expensive flow that recreate the
costly state, the final recorded run included; past that, report what's left. The final recorded run is
the full flow from the start, once, without a reuse switch. "run QA" never uses one (`qa-assist run`
refuses `QA_REUSE_*` without `--only <one id>`).

Draft flows as **whole user journeys**, start to finish: when one flow needs state another creates (a
record, an upload, saved settings) or they are steps of one user task, make them one flow, never
separate flows where a later one looks for "the newest X". Split only when a journey can't fit one time
limit, and chain the parts with front matter `after: [<id>]` (plus `restart: before` / `timeout:` when
needed). Reviewing an existing flow set: propose such merges in the one flow-set message.

Run the CLI with the command in `qa-assist/qa.config.json` → `cli` (default `npx -y github:sudipnext/qa-assist`).

## Scripts follow the flow spec

A green run is worthless if the script didn't do what the flow describes. The script must capture the
journey the user intended.

**Intent before code.** Before writing a script, restate each numbered spec step in three parts:
the user action, where it happens (page and element), and the observable result that proves it worked
(taken from "What good looks like" / "Watch for"). Then write the script from that restatement:

- **One `step()` per numbered spec step**, titled with the same number: spec `3. Generate the deck` →
  `step("3. Generate the deck", …)`. Sub-checks go inside it. Helper steps the spec doesn't describe
  (sign in first, put a setting back) start with `setup:` or `0.`. `qa-assist stamp <id>` refuses a
  script whose steps are missing, duplicated, out of order or not in the spec, and lists why;
  `qa-assist flows` shows `drift` when a stamped script no longer lines up.
- **Drive the UI the way the spec says.** Don't use an API call, a `page.goto` jump or pre-seeded state
  where the spec describes a user action, except for steps the spec calls setup.
- **Make every choice a user would make, explicitly** (language, provider, template, model…), with exact
  matches, and assert the chosen value. A `hasText: "English"` filter also matches "Auto (English)".
- **Assert the observable result**, not just "no error" or "the element exists".
- Every "What good looks like" and "Watch for" line maps to at least one assertion or a `note()` the
  judge checks. List the lines that can't be automated in the script's header comment.

**Intent review after a pass.** Walk the step screenshots in order beside the spec steps (`review.md`
has the table) and confirm the journey is the one the user described: the right page, the right data,
the right result. Record `matches_spec: "yes"` or `"no"` with a one-line `spec_reason` for every step in
`judgments.json`. A "no" (wrong item, a skipped choice, a check that passed on the wrong element) is a
script bug: triage it `test-bug` and list the flow as "needs rebuild" (rebuilt when the user says
"build scripts", then QA runs again). `qa-assist report` refuses a pass with any "no", or with a
passed flow whose steps have no `matches_spec`.

## Watch a script while you build it

While a script is new or being fixed (building it, never during a QA run), don't wait for the run to end:

1. Run the flow in the background: `qa-assist run --only <id> --fail-fast`.
2. Follow it: `qa-assist watch latest --follow` prints each step as it ends, with its screenshot path
   (`<run>/live.md` has the current flow, step, last failure and newest screenshot).
3. Open each new step screenshot with your image tool as it appears and compare it with what the step
   expects.
4. When a step fails, read its FAILED screenshot and error; for more, open the flow's Playwright trace
   (`npx playwright show-trace <run>/traces/<flow>.zip`, kept for every flow that failed).
   When a step is wrong because of the script (wrong element, wrong page, a required choice not made,
   waiting on the wrong thing): `qa-assist stop latest`, fix the script, `qa-assist stamp <id>`, rerun
   that flow.
5. Once the script behaves, run that flow once more without `--fail-fast` to confirm it.

Paid flows: watch them closely, so a broken script doesn't spend credits on later steps.

## Ask only for

- What only the user can do or give: secret values (they copy them into `qa-assist/.env.qa` themselves,
  never into the chat), a manual sign-in or 2FA.
- Serious, hard-to-undo actions: deleting or overwriting real data, testing against production or a
  shared environment, spending real money on a paid provider the first time.

Batch these into the one opening message. No "shall I continue?", no questions between flows, no asking
again what was already answered (in the chat, `qa.config.json` or `knowledge/`, via `qa-assist recall`).

## Never

- Read, print or paste `qa-assist/.env.qa` values (key names only, via `qa-assist doctor`), or the values
  in the app's own env files. The user copies the variables the tests need into `.env.qa`, keeping the
  app's names.
- Test against production, or start, stop or change anything other than the app through `qa.config.json`
  (`app.start` / `app.stop`).
- Weaken or delete an assertion to make a run pass, or call a run PASS when scripted checks failed or
  the screenshots show a journey other than the one the spec describes.
- Write scripts for flows the user hasn't approved (they wrote it, asked for it, or approved the drafted
  set), edit `qa-assist/flows/*.md` without that approval, commit `qa-assist/reports/`, or post results
  anywhere unless asked.
