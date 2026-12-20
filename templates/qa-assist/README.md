# qa-assist

Scripted browser QA for this repo, judged by a coding agent, set up with the [qa-assist](https://github.com/sudipnext/qa-assist) CLI.

- `flows/*.md`: **what** to test, in plain language (people own these)
- `scripts/*.flow.mjs`: Playwright flow scripts the agent writes from the flows (they import `lib/qa.mjs`)
- `AGENTS.md`: the playbook the agent follows ("Start QA")
- `NOTES.md`: what the agent learned about this app
- `qa.config.json`: how to start the app, where it runs, and `browser.headed` (headless unless `true`)
- `.env.qa`: the test env: variables copied from the app's env file, same names (gitignored)
- `reports/runs/<run>/report.html`: results (gitignored)

Ask your agent: "Start QA" (it sets things up and asks you once), "QA this branch", "QA only checkout",
or "add a QA flow for …".
