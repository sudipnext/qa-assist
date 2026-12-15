---
name: qa-assist
description: "Browser QA for any web app with k6 scripts that you write and judge. Use when the user asks to set up QA or qa-assist in a repo, to 'start doing QA', 'QA this branch', run a QA or regression pass, smoke-test or release-check a web app, or to add/update a QA flow. You write k6 browser scripts from the team's plain-language flows, run them with the qa-assist CLI, review every screenshot yourself and write the report."
---

# qa-assist

The repo's QA lives in `qa-assist/`. People write **what** to test in `qa-assist/flows/*.md`; you write the
k6 scripts, run them with the `qa-assist` CLI, judge the screenshots and write the report.

## 1. Is it set up?

Look for `qa-assist/qa.config.json` from the repo root.

- **Not there** and the user asked to set up QA (or to start QA): run
  `qa-assist init --link-agents` from the repo root. If `qa-assist` isn't on PATH, use
  `npx -y github:sudipnext/qa-assist init --link-agents` instead. `init` records the right command prefix in
  `qa-assist/qa.config.json` → `cli`. `--link-agents` adds a one-line pointer in
  the repo's `AGENTS.md` / `CLAUDE.md` so future sessions find the playbook; skip it if the user doesn't want
  those files touched.
- **There**: go straight to step 2.

## 2. Follow the playbook

Read `qa-assist/AGENTS.md` and follow it. It is versioned with the repo and is the source of truth:
setup (section A), drafting flows from what the user says (B), writing scripts (C), and the full QA run:
run → judge every screenshot → triage → `judgments.json` → `qa-assist report` → `report.md` → reply (D).

Run the CLI with the command in `qa-assist/qa.config.json` → `cli` (default `npx -y github:sudipnext/qa-assist`).

## Never

- Read, print or paste `qa-assist/.env.qa` values (key names only, via `qa-assist doctor`).
- Weaken or delete an assertion to make a run pass, or call a run PASS when scripted checks failed.
- Edit `qa-assist/flows/*.md` without the user's OK, commit `qa-assist/reports/`, or post results anywhere
  unless asked.
