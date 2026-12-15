---
name: qa-assist
description: "Browser QA for any web app with k6 scripts that you write and judge. Use when the user asks to set up QA or qa-assist in a repo, to 'start QA', 'start doing QA', 'QA this branch', run a QA or regression pass, smoke-test or release-check a web app, or to add/update a QA flow. You write k6 browser scripts from the team's plain-language flows, run them with the qa-assist CLI, review every screenshot yourself and write the report."
---

# qa-assist

The repo's QA lives in `qa-assist/`. People write **what** to test in `qa-assist/flows/*.md`; you write the
k6 scripts, run them with the `qa-assist` CLI, judge the screenshots and write the report.

## 1. Is it set up?

Look for `qa-assist/qa.config.json` from the repo root.

- **Not there:** set QA up with the user, in stages, waiting at a checkpoint after each:
  1. setup (`qa-assist/` with `qa.config.json`, `flows/`, `scripts/`, `fixtures/`, `reports/` and
     `.env.qa`, both gitignored), 2. flows (the user writes them, or you propose a short list),
  3. k6 scripts, only for approved flows, 4. run + report.
  If they said "start QA" or similar, your first reply is short: these stages, then only the questions
  you can't answer from the repo. First of all, where to test: (a) a deployed URL such as staging (is
  creating test data there OK?), (b) an app already running locally ("I can look for apps on your
  localhost ports, OK?"), or (c) you start it (name the start options you found: compose service, dev
  script, Makefile target). Run `init` once they agree; right away if they explicitly asked to set QA up.
  After `init`, `qa-assist/AGENTS.md` section 0 has the full conversation.

  `init`: run `qa-assist init --link-agents` from the repo root. If `qa-assist` isn't on PATH, use
  `npx -y github:sudipnext/qa-assist init --link-agents` instead. `init` records the right command prefix
  in `qa-assist/qa.config.json` → `cli`. `--link-agents` adds a one-line pointer in the repo's
  `AGENTS.md` / `CLAUDE.md` so future sessions find the playbook; skip it if the user doesn't want those
  files touched.
- **There**: go straight to step 2.

## 2. Follow the playbook

Read `qa-assist/AGENTS.md` and follow it. It is versioned with the repo and is the source of truth:
the staged conversation and checkpoints (section 0), setup (A), proposing and drafting flows for the
user's approval (B), writing scripts for approved flows (C), and the full QA run:
run → judge every screenshot → triage → `judgments.json` → `qa-assist report` → `report.md` → reply (D).

Run the CLI with the command in `qa-assist/qa.config.json` → `cli` (default `npx -y github:sudipnext/qa-assist`).

## Never

- Read, print or paste `qa-assist/.env.qa` values (key names only, via `qa-assist doctor`), or the values
  in the app's own env files. The user copies the variables the tests need into `.env.qa`, keeping the
  app's names.
- Scan ports (`qa-assist discover`), start or stop apps or containers, or test a deployed URL without
  the user's OK. Never test against production.
- Weaken or delete an assertion to make a run pass, or call a run PASS when scripted checks failed.
- Write scripts for flows the user hasn't approved, edit `qa-assist/flows/*.md` without the user's OK,
  commit `qa-assist/reports/`, or post results anywhere unless asked.
