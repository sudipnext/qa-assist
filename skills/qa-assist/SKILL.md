---
name: qa-assist
description: "Browser QA for any web app with k6 scripts that you write and judge. Use when the user asks to set up QA or qa-assist in a repo, to 'start QA', 'start doing QA', 'QA this branch', run a QA or regression pass, smoke-test or release-check a web app, or to add/update a QA flow. You write k6 browser scripts from the team's plain-language flows, run them with the qa-assist CLI, review every screenshot yourself and write the report."
---

# qa-assist

The repo's QA lives in `qa-assist/`. People write **what** to test in `qa-assist/flows/*.md`; you write the
k6 scripts, run them with the `qa-assist` CLI, judge the screenshots and write the report.

Work it out yourself and ask the user as little as possible: discover from the repo, pick a sensible
default, act, and say what you chose in your next summary.

## 1. Is it set up?

Look for `qa-assist/qa.config.json` from the repo root.

- **Not there:** run `qa-assist init --link-agents` from the repo root right away. If `qa-assist` isn't on
  PATH, use `npx -y github:sudipnext/qa-assist init --link-agents`. `init` records the right command
  prefix in `qa-assist/qa.config.json` → `cli`; `--link-agents` adds a one-line pointer in the repo's
  `AGENTS.md` / `CLAUDE.md` so future sessions find the playbook. Then follow `qa-assist/AGENTS.md`
  section 0: read the repo, run `qa-assist discover` (read-only) to find a running app, fill the config,
  draft the flows, run `qa-assist doctor`, and only then send the user **one** message with what you set
  up, the drafted flows and every question left, batched: headed or headless browser (default headless,
  saved as `browser.headed` in `qa.config.json`), the env names they must copy into `.env.qa`, and
  anything serious (a shared or deployed environment, paid providers). One "go" approves it all.
- **There**: go straight to step 2.

## 2. Follow the playbook

Read `qa-assist/AGENTS.md` and follow it. It is versioned with the repo and is the source of truth:
the one opening message (section 0), setup (A), drafting flows for a single approval of the set (B),
writing scripts for approved flows and fixing their failures yourself (C), and the full QA run, every flow
finished before judging: run → fix and rerun script failures → judge every screenshot → triage →
`judgments.json` → `qa-assist report` → `report.md` → reply (D).

Draft flows as **whole user journeys**, start to finish: when one flow needs state another creates (a
record, an upload, saved settings) or they are steps of one user task, make them one flow, never
separate flows where a later one looks for "the newest X". Split only when a journey can't fit one time
limit, and chain the parts with front matter `after: [<id>]` (plus `restart: before` / `timeout:` when
needed). Reviewing an existing flow set: propose such merges in the one flow-set message.

Run the CLI with the command in `qa-assist/qa.config.json` → `cli` (default `npx -y github:sudipnext/qa-assist`).

## Watch a script while it runs

While a script is new or being fixed, don't wait for the run to end:

1. Run the flow in the background: `qa-assist run --only <id> --fail-fast`.
2. Follow it: `qa-assist watch latest --follow` prints each step as it ends, with its screenshot path
   (`<run>/live.md` has the current flow, step, last failure and newest screenshot).
3. Open each new step screenshot with your image tool as it appears and compare it with what the step
   expects.
4. When a step is wrong because of the script (wrong element, wrong page, a required choice not made,
   waiting on the wrong thing): `qa-assist stop latest`, fix the script, `qa-assist stamp <id>`, rerun
   that flow.
5. Once the script behaves, do one full run without `--fail-fast` for the record.

Paid flows: watch them closely, so a broken script doesn't spend credits on later steps.

## Ask only for

- What only the user can do or give: secret values (they copy them into `qa-assist/.env.qa` themselves,
  never into the chat), a manual sign-in or 2FA.
- Serious, hard-to-undo actions: deleting or overwriting real data, testing against production or a
  shared environment, spending real money on a paid provider the first time.

Batch these into the one opening message. No "shall I continue?", no questions between flows, no asking
again what was already answered (in the chat, `qa.config.json` or `NOTES.md`).

## Never

- Read, print or paste `qa-assist/.env.qa` values (key names only, via `qa-assist doctor`), or the values
  in the app's own env files. The user copies the variables the tests need into `.env.qa`, keeping the
  app's names.
- Test against production, or start, stop or change anything other than the app through `qa.config.json`
  (`app.start` / `app.stop`).
- Weaken or delete an assertion to make a run pass, or call a run PASS when scripted checks failed.
- Write scripts for flows the user hasn't approved (they wrote it, asked for it, or approved the drafted
  set), edit `qa-assist/flows/*.md` without that approval, commit `qa-assist/reports/`, or post results
  anywhere unless asked.
