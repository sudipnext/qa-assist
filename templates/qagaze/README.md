# QAGaze

Scripted browser QA for this repo, judged by a coding agent, set up with the
[QAGaze](https://github.com/sudipnext/qagaze) CLI.

- `flows/*.md`: **what** to test, in plain language (people own these)
- `scripts/*.flow.mjs`: Playwright flow scripts the agent writes from the flows (they import `lib/qa.mjs`)
- `AGENTS.md`: the playbook the agent follows ("Start QA"); `PRACTICES.md`: how it tests, like a QA
  engineer (what to cover, what counts as wrong, how to write a finding)
- `knowledge/`: what QA has learned about this app, committed and reviewed in PRs. `bugs/` is the bug
  ledger (one file per bug, tracked across runs, with your priority), `decisions/` the team's rulings on
  findings (`qagaze decide`), `flows/<id>.md` the agent's notes per flow, `lessons.md` app-wide lessons,
  `app.md` the app map: what is covered and what isn't yet. `qagaze recall` prints the part a flow needs.
- `qa.config.json`: how to start the app, where it runs, `mode` (how much QA may change: `read-only`,
  `standard`, `full`), `disabled` (flows switched off), `browser.headed` (headless unless `true`),
  accessibility checks (`checks`), page budgets (`budgets`), knowledge limits (`knowledge`) and, if you
  add it, `crawl` defaults
- `.env.qa`: test accounts and keys, copied from the app's env file under the same names (gitignored)
- `reports/runs/<run>/report.html`: results (gitignored)

Ask your agent: "Start QA" (it sets things up and asks you once), "QA this branch", "QA only checkout",
"crawl" (every linked page, no scripts), "add a QA flow for …", or tell it a finding is intended, a false
positive or urgent. `qagaze plan` shows what a run would test; `qagaze dashboard` opens a local page to
follow QA live and steer it.
