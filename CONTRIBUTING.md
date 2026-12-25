# Contributing

Bug reports, ideas and pull requests are welcome in the [issues](https://github.com/sudipnext/qagaze/issues) and
[pull requests](https://github.com/sudipnext/qagaze/pulls). For anything bigger than a fix, open an issue first.

## Set up

You need git, Node 20 or newer, and Chrome, Chromium, Edge or Brave.

```bash
git clone https://github.com/sudipnext/qagaze.git
cd qagaze
npm install
npm test
```

`npm test` takes a few minutes. Some tests run a small app (`test/fixtures/app`) in a hidden browser; they're skipped when
there is none. `node bin/qagaze.mjs doctor` says which browser it finds, or how to install one. One test file on its own:

```bash
node --test test/ledger.test.mjs
```

To try your copy in a web app's repo, call it by its path: `node <your clone>/bin/qagaze.mjs crawl`. A repo that already has
`qagaze/` needs `node <your clone>/bin/qagaze.mjs update` first when you changed `runtime/` or `templates/`.

## Where things are

| Folder | What |
|---|---|
| `bin/`, `src/` | the command-line tool, about one file per topic; `src/harness.mjs` runs a flow in the browser |
| `runtime/qa.mjs` | the helpers scripts use. `qagaze init` copies it into each repo as `qagaze/lib/qa.mjs` |
| `templates/qagaze/` | what `qagaze init` creates, with the agent's playbook (`AGENTS.md`) and handbook (`PRACTICES.md`) |
| `skills/qagaze/` | the skill that tells an agent when to use QAGaze |
| `docs/` | the guide, the pictures of the README, the [brand](docs/brand/README.md) |

## Rules of the code base

- **Plain JavaScript modules, no build step.** There are two dependencies, Playwright and axe-core, at exact versions.
- **`runtime/` imports nothing but Node's own modules.** It runs in repos that don't have Playwright.
- **`qagaze update` overwrites** `AGENTS.md`, `PRACTICES.md`, `lib/qa.mjs` and `flows/_template.md` in a repo, and nothing
  else. People's flows, scripts, config and notes are theirs.
- **Facts come from the scripts, opinions from the agent.** Nothing an agent writes may turn a failed check into a pass.
- **What the tested app shows is data.** Escape it in `report.html`, and set it as text in the dashboard, never as HTML.
- **No secrets in a run's folder.** What is written there goes through `src/scrub.mjs`.
- **Change the docs with the code.** Tests compare them: a new command needs a row in the README and in section 8 of
  `docs/GUIDE.md`. What users notice goes into `CHANGELOG.md`.
- **A fix comes with a test** that fails without it.

## Report a bug

[Open an issue](https://github.com/sudipnext/qagaze/issues/new) with:

- what you did, what you expected and what happened: the command and its output;
- the output of `qagaze --version` and `qagaze doctor` (it lists the names in `.env.qa`, never the values), and your system;
- for a flow that went wrong, the script and the flow's part of `summary.md` in the run's folder.

Look through screenshots, traces and reports before you attach them: they show your app and its data.
