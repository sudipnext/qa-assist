<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/qagaze-wordmark-dark.svg">
    <img src="docs/brand/qagaze-wordmark.svg" alt="QAGaze" width="360">
  </picture>
</p>

<p align="center">
  <strong>QA for teams without a QA team.</strong><br>
  Describe what to test in your web app in plain language. Your coding agent turns it into Playwright scripts, runs them,
  looks at every screenshot and reports the bugs.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#first-run">First run</a> ·
  <a href="docs/GUIDE.md">Guide</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="LICENSE">MIT licence</a> ·
  Node 20 or newer
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/report-dark.png">
    <img src="docs/images/report-light.png" width="830" alt="A QAGaze report with the verdict Fail: 3 of 4 flows passed. The first finding is a blocker, an order that costs more than the cart said, with its impact, steps to reproduce, expected and actual result, likely cause and suggested fix.">
  </picture>
</p>

<p align="center"><sub>The top of a real report. The app is a small demo shop with a few bugs in it.</sub></p>

It works with Claude Code, Codex, Hermes and any other coding agent that can run commands and look at images. QAGaze
itself needs no API key: the agent you already use is the judge.

## How it works

**1. You write what to test,** one *flow* per user journey, or say it in the chat and correct the agent's draft. This one
found the bug above:

```markdown
---
id: checkout
title: A guest can buy with a discount code
data: write
---
## Steps
1. Open the teapot and add 2 to the cart
2. Apply the discount code WELCOME10
3. Check out as a guest: name "QA Guest", email qa+guest@example.test, any address
4. Place the order

## What good looks like
- After step 2: a discount of $7.80 and a total of $75.20
- After step 4: "Thank you", an order number, and the same total as in the cart
```

**2. Your agent writes the script once, and `qagaze run` replays it** in headless Chrome, with no agent in the loop. It
records every step: the screenshot, the page's text, console errors, failed requests, accessibility problems and
loading times.

<p align="center">
  <img src="docs/images/terminal.png" width="830" alt="The end of a run in the terminal: the checkout flow fails at step 4 because the total is $83.00 instead of $75.20, two more flows pass, and the last lines say GATE FAILED, how long it took and where the report is.">
</p>

<details>
<summary>What the script looks like</summary>

`qagaze/scripts/checkout.flow.mjs`, shortened. There is one `step()` for each numbered step, and `page` and `expect` are
Playwright's own.

```js
import { flow, step, expect, env } from "../lib/qa.mjs";

export default flow("A guest can buy with a discount code", async ({ page }) => {
  const total = page.getByTestId("total");

  await step("1. Add two teapots to the cart", async () => {
    await page.goto(env.url("/"));
    await page.getByRole("link", { name: /Teapot/ }).click();
    await page.getByLabel("Quantity").fill("2");
    await page.getByRole("button", { name: "Add to cart" }).click();
    await expect(page.getByRole("row", { name: /Teapot 2 \$78\.00/ })).toBeVisible();
  }, { expect: "Two teapots for $78.00 in the cart" });

  await step("2. Apply the discount code", async () => {
    await page.getByLabel("Discount code").fill("WELCOME10");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(total).toHaveText("$75.20");
  }, { expect: "A discount of $7.80 and a total of $75.20" });

  // … steps 3 and 4
});
```

</details>

**3. The agent looks at every screenshot, and you have the last word.** In the demo shop, the script caught the wrong
total. The agent also saw what no script checked: a product name printed over its price, and an account page that says
"Customer since Invalid Date". Answer in plain words, "F2 is intended" or "F1 first", and the next run remembers it.

## Install

You need git, Node 20 or newer, and a coding agent. Once per machine:

```bash
curl -fsSL https://raw.githubusercontent.com/sudipnext/qagaze/main/install.sh | sh
```

This puts the tool and Playwright in `~/.qagaze` and links the `qagaze` command into `~/.local/bin`. It downloads a
Chromium only when it finds no Chrome, Chromium, Edge or Brave. It also puts a skill that teaches agents QAGaze into
`~/.claude`, `~/.codex`, `~/.hermes` and `~/.agents`, whichever exist: restart your agent so it picks that up. Later,
`qagaze upgrade` updates the tool and the skill.

Without installing, `npx -y github:sudipnext/qagaze <command>` works in place of `qagaze <command>`.

## First run

Open your agent in your repo and say:

> Start QA

1. **It prepares:** creates `qagaze/`, finds out how to start your app, drafts a few flows and crawls every page it can reach
   without signing in.
2. **It asks once:** one message with what the crawl found, the flows and the questions only you can answer, such as how much
   QA may change and which test accounts to put in `qagaze/.env.qa`.
3. **You say "go".** It writes the scripts, runs them and answers with the verdict, the top findings and the path of the
   report.

Commit `qagaze/`, so that your team shares the flows, scripts and known bugs. `.env.qa` and the reports stay out of git.

After that, **"run QA"** runs the scripts as they are and reports, and **"build scripts"** writes those of new and changed
flows. The guide has [everything else you can say](docs/GUIDE.md#4-running-qa) and
[the setup by hand](docs/GUIDE.md#2-once-per-repo-start-qa).

**Only want a quick look?** Crawl an app that is already running, with no flows and no agent. In your repo:

```bash
qagaze init                                  # creates qagaze/
qagaze crawl --url http://localhost:3000     # your app's address
```

It follows the links from the start page, up to 50 pages unless you ask for more, and prints the broken ones, page errors
and the path of a report with all screenshots.

## What you get

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.png">
    <img src="docs/images/dashboard-light.png" width="830" alt="The QAGaze dashboard: the run's verdict and summary, four flows with one that failed and its four step screenshots, a box to message the agent, and the list of what was done.">
  </picture>
</p>

- **A report** with the impact, steps, expected and actual result, likely cause and fix of each finding, in two groups: "Fix
  before release" and "Polish and questions".
- **A dashboard** (`qagaze dashboard`, pictured): a page on your own machine to watch a run, set priorities, switch flows off
  and message your agent.
- **A bug ledger in your repo** that tells new bugs from recurring, regressed and fixed ones. What you called intended or a
  false positive stays off the list.
- **A plan** (`qagaze plan`): what a run will test, what each flow does to your data, and what nothing covers yet.
- **Checks on every step:** accessibility (axe-core), console errors, failed requests and loading times. They warn, or fail
  the run if you want.

## What it guarantees

- **Pass or fail is a fact, not an opinion.** A failed scripted check fails the run, and `qagaze report` refuses an agent's
  "pass" on top of it. A run in which every flow was skipped says `NOTHING TESTED`.
- **A green script did what you wrote.** Each numbered step of a flow is exactly one step of its script (helper steps start
  with `setup:`); otherwise the script counts as `drift` and is skipped as *not built*. After a pass the agent compares each
  screenshot with your step and records `matches_spec: yes` or `no`. One `no` rules out a pass.
- **QA doesn't fix its own tests.** In a QA run the scripts are frozen. One that broke is reported as *needs rebuild*, and
  the report warns if `scripts changed during the run`.
- **A bug closes only on evidence:** the check that found it passes again, or the agent looked for it and it was gone.
- **Your app doesn't keep running.** If QAGaze started it, QAGaze stops it, also after a crash or Ctrl-C.
- **Secrets stay out of the reports.** The secret values of `.env.qa` and common kinds of tokens are replaced in every text
  file and trace, and in the findings the bug ledger keeps. Password fields are blacked out in screenshots. The guide says
  [what that can't cover](docs/GUIDE.md#secrets).

## How much QA may change

One setting, `mode` in `qagaze/qa.config.json`:

| Mode | Runs flows that |
|---|---|
| `read-only` | only look, or sign in with accounts you gave |
| `standard` (default) | also create, change and delete their own test data through the app |
| `full` | also sign up test accounts, or seed and reset a local database with your repo's own tools |

The mode goes by what each flow says it does (`data: read`, `write` or `setup`). It chooses flows; it doesn't lock anything.
The agent's playbook rules out production in every mode.

## Commands

Your agent runs them; you can too. Every option is in [the guide](docs/GUIDE.md#8-commands) and in `qagaze <command> --help`.

<details>
<summary>All commands</summary>

| Command | |
|---|---|
| `qagaze init` | create `qagaze/` in this repo |
| `qagaze discover` | list local ports that answer HTTP, to find your app |
| `qagaze doctor` | check Node, the browser, the config, `.env.qa`, the app, the flows and their scripts |
| `qagaze new <id>` | a new flow from the template |
| `qagaze flows` | the flows and the state of their scripts; switch flows off and on |
| `qagaze stamp <id>` | mark a script as written from its flow; refuses one that doesn't follow it |
| `qagaze plan` | what a run would test and skip, and what it needs from you |
| `qagaze run` | start the app, run the scripts, collect the evidence (`--strict` for CI, `--fail-fast` while building) |
| `qagaze crawl` | open every linked page: screenshots, broken links, page errors |
| `qagaze watch` | what a run is doing; `qagaze watch latest --follow` prints each step as it ends |
| `qagaze stop` | end the running flow; `qagaze stop latest --all` ends the whole run |
| `qagaze report` | check the agent's judgments, build `report.html`, update the bug ledger |
| `qagaze bugs` | the bug ledger |
| `qagaze decide` | record that a finding is intended, ignored, a false positive or accepted until a date |
| `qagaze decisions` | list the decisions, or take one back |
| `qagaze triage` | set a bug's priority or severity |
| `qagaze dashboard` | the local page to follow QA and steer it |
| `qagaze inbox` | for the agent: what you did or asked in the dashboard |
| `qagaze recall <flow>` | for the agent: a short brief of what's known about a flow, a route or a branch |
| `qagaze knowledge` | what QA has noted about your app; `qagaze knowledge --check` lists what to tidy |
| `qagaze update` | refresh the files QAGaze owns in this repo |
| `qagaze upgrade` | update the installed tool and skill |
| `qagaze install-skill` | install the agent skill, for example for an agent you added later |

</details>

## Limits

- Chromium-based browsers only: Chrome, Chromium, Edge, Brave. No Firefox or Safari.
- Developed and tested on Linux. The installer and the `qagaze` command are shell scripts; Windows is untested.
- Scripts use Playwright's `page` and `expect`, but not its test runner: no `test()` blocks, no `toHaveScreenshot`.
- `qagaze crawl` never signs in, and it names collapsed menus instead of opening them.
- No video. Flows that failed keep a Playwright trace, which `npx playwright show-trace` opens.
- The verdict is as good as the agent that looks at the screenshots. The scripted checks don't depend on it.

## More

- [Guide](docs/GUIDE.md): setup, writing flows, reading the report, configuration, CI, troubleshooting
- [Playbook](templates/qagaze/AGENTS.md) and [handbook](templates/qagaze/PRACTICES.md): what your agent follows
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md), and [how to report a bug](CONTRIBUTING.md#report-a-bug)

[MIT licence](LICENSE)
