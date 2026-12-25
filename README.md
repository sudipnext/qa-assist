<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/qagaze-wordmark-dark.svg">
    <img src="docs/brand/qagaze-wordmark.svg" alt="QAGaze" width="380">
  </picture>
</p>

<h3 align="center">Browser QA for web apps, done by your coding agent</h3>

<p align="center">
  QAGaze is a command-line tool and a skill for Claude Code, Codex and other coding agents.<br>
  Say in plain language what to test. Your agent writes the Playwright scripts, runs them,<br>
  looks at every screenshot and reports the bugs.
</p>

<p align="center">
  <a href="CHANGELOG.md"><img src="https://img.shields.io/github/package-json/v/sudipnext/qagaze?style=flat-square&label=version&labelColor=30363d&color=1363ff" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-1363ff?style=flat-square&labelColor=30363d" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2020-1363ff?style=flat-square&labelColor=30363d" alt="Node 20 or newer">
  <img src="https://img.shields.io/badge/built%20on-Playwright-1363ff?style=flat-square&labelColor=30363d" alt="Built on Playwright">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;·&nbsp;
  <a href="#what-you-get">What you get</a> &nbsp;·&nbsp;
  <a href="docs/GUIDE.md">Guide</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-dark.png">
    <img src="docs/images/how-light.png" width="860" alt="How it works, in three steps. 1, you say what to test: a text file with four numbered steps, from adding two teapots to placing the order, and what good looks like: the same total as in the cart. 2, QAGaze runs it: a screenshot of each step; three passed, and the fourth failed because the total is $83.00 instead of $75.20. 3, your agent reports the bug: a blocker, the order costs more than the cart said, with the likely cause.">
  </picture>
</p>

## Quick start

**1. Install it,** once per machine. You need git and Node 20 or newer.

```bash
curl -fsSL https://raw.githubusercontent.com/sudipnext/qagaze/main/install.sh | sh
```

**2. Restart your coding agent, open it in your app's repo and say:**

> Start QA

It finds out how to start your app, looks at the pages it can reach and drafts what to test. Then it asks you once: is the
draft right, how much may it change in your app, and what does it need from you, such as a test account? Say **"go"**, and it
writes the scripts, runs them and answers with a verdict, the top bugs and a report.

After that, say **"run QA"** when you want to know if the app still works, and **"build scripts"** when you add or change what
to test. The guide has [more you can say](docs/GUIDE.md#4-running-qa).

QAGaze needs no API key of its own: the agent you already use looks at the screenshots, which counts toward your normal usage.
It works with any coding agent that can run commands and look at images.

<details>
<summary><b>Just want a quick look?</b> Crawl a running app, with no agent</summary>

<br>

In your repo:

```bash
qagaze init                                  # creates qagaze/
qagaze crawl --url http://localhost:3000     # your app's address
```

It follows the links on your site from the start page, up to 3 links deep and 50 pages unless you ask for more. It prints
the broken links, the page errors and the path of a report with all screenshots.

</details>

<details>
<summary><b>What the installer does</b></summary>

<br>

It puts the tool and Playwright in `~/.qagaze` and links the `qagaze` command into `~/.local/bin`. It downloads a Chromium
only when it finds no Chrome, Chromium, Edge or Brave (on a Mac it looks for Chrome only). It also puts a skill that teaches agents QAGaze into `~/.claude`,
`~/.codex`, `~/.hermes` and `~/.agents`, whichever exist. Later, `qagaze upgrade` updates the tool and the skill.

Without installing, `npx -y github:sudipnext/qagaze <command>` works in place of `qagaze <command>`.

</details>

## How it works

1. **You say what to test.** Each user journey is a *flow*: a text file with numbered steps and what good looks like. Your
   agent drafts the first ones, and you correct them in the chat or in the file.
2. **QAGaze runs it.** Your agent writes one script per flow. From then on, `qagaze run` runs the scripts in a hidden browser
   without the agent, and saves a screenshot, the page's text, errors and timings of every step.
3. **Your agent reports the bugs.** It compares every screenshot with your text, so it also sees what no script checks. Each
   bug has a number: answer "F2 is intended" or "F1 first", and later runs remember it.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/report-dark.png">
    <img src="docs/images/report-light.png" width="860" alt="A QAGaze report with the verdict Fail: 3 of 4 flows passed. The first finding is a blocker, an order that costs more than the cart said, with its impact, steps to reproduce, expected and actual result, likely cause and suggested fix.">
  </picture>
</p>

<p align="center"><sub>The report on a small demo shop that has a few bugs in it on purpose.</sub></p>

<details>
<summary><b>What a script looks like</b></summary>

<br>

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

<details>
<summary><b>What a run prints</b></summary>

<br>

```text
▶ checkout
  ✓ 1. Add two teapots to the cart 0.3s
  ✓ 2. Apply the discount code 0.1s
  ✓ 3. Check out as a guest 0.1s
  ✗ 4. Place the order 10.1s  the order's total differs from the cart's · … · Expected: "$75.20" · Received: "$83.00"
  FAILED checkout (13.1s)  step 4 "4. Place the order": the order's total differs from the cart's · …
▶ search
  ✓ 1. Search for "mug" 0.2s
  ✓ 2. Search for "zebra" 0.1s
  passed search (2.3s)
…
GATE FAILED  3 passed, 1 failed, 0 skipped · 1 accessibility rule broken, 4 across flows (warn) · 1 budget breach (warn)
```

</details>

## What you get

<table>
  <tr>
    <td width="50%" valign="top"><b>Findings a developer can act on</b><br>Impact, steps to reproduce, expected and actual result, likely cause and suggested fix, sorted into "Fix before release" and "Polish and questions".</td>
    <td width="50%" valign="top"><b>A list of known bugs</b><br>A file in your repo keeps every bug, so a report says which ones are new, which were there before, which are fixed and which came back.</td>
  </tr>
  <tr>
    <td valign="top"><b>Checks on every step</b><br>Accessibility (axe-core), console errors, failed requests and loading times. They warn, or fail the run if you want.</td>
    <td valign="top"><b>A crawl of your site</b><br>Screenshots, broken links and page errors of the pages your links lead to, with nothing to write first.</td>
  </tr>
  <tr>
    <td valign="top"><b>A plan before the run</b><br><code>qagaze plan</code> says what a run will test, what each flow does to your data, and which gaps your agent has noted.</td>
    <td valign="top"><b>A dashboard on your machine</b><br><code>qagaze dashboard</code>: watch a run, set priorities, switch flows off and message your agent.</td>
  </tr>
</table>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.png">
    <img src="docs/images/dashboard-light.png" width="860" alt="The QAGaze dashboard: the run's verdict and summary, four flows with one that failed and its four step screenshots, a box to message the agent, and the list of what was done.">
  </picture>
</p>

QAGaze keeps its files in `qagaze/` in your repo, and "Start QA" adds a short pointer to them to your `AGENTS.md` and
`CLAUDE.md`. Commit both, and your team shares the flows, scripts and known bugs. Test accounts (`.env.qa`) and reports stay
out of git.

## What you can rely on

- **The agent can't turn a failure into a pass.** If a scripted check fails, the run fails, and `qagaze report` refuses a
  "pass". If all checks pass, the agent can still fail the run for what it sees in the screenshots. If every flow was
  skipped, the run says `NOTHING TESTED`.
- **A script has to follow your steps.** Every numbered step has exactly one step in the script, in the same order. If not,
  QAGaze skips the script and says so. If the agent finds that a screenshot doesn't match your step, the run can't pass.
- **QA doesn't fix its own tests.** During "run QA" the scripts are frozen. One that no longer fits the app is reported, not
  quietly changed.
- **A bug closes only on evidence:** the check that found it passes again, or the agent looked for it and it was gone.
- **QAGaze stops what it started.** If it started your app, it stops it at the end, also after a crash or Ctrl-C. An app that
  was already running stays up.
- **Known secrets are removed from the reports.** The secret values of `.env.qa` and common kinds of tokens are replaced in
  text files and traces, and password fields are blacked out in screenshots. A secret that your app shows elsewhere on a page
  is still in the screenshot. The guide has [the details](docs/GUIDE.md#secrets).

### How much QA may change

One setting, `mode` in `qagaze/qa.config.json`:

| Mode | Runs flows that |
|---|---|
| `read-only` | only look, or sign in with accounts you gave |
| `standard` (default) | also create, change and delete their own test data through the app |
| `full` | also sign up test accounts, or seed and reset a local database with your repo's own tools |

Each flow says what it does to data (`read`, `write` or `setup`), and the mode decides which of them run. It's a choice, not a
lock: a script that is labelled `read` and changes data anyway isn't stopped. Your agent is told never to test production,
but nothing blocks it, so give it a test copy of your app.

## Commands

Your agent runs them; you can too. Every option is in [the guide](docs/GUIDE.md#8-commands) and in `qagaze <command> --help`.

<details>
<summary><b>All commands</b></summary>

<br>

| Command | What it does |
|---|---|
| `qagaze init` | create `qagaze/` in this repo |
| `qagaze discover` | list local ports that answer HTTP, to find your app |
| `qagaze doctor` | check Node, the browser, the config, `.env.qa`, the app, the flows and their scripts |
| `qagaze new <id>` | a new flow from the template |
| `qagaze flows` | the flows and the state of their scripts; switch flows off and on |
| `qagaze stamp <id>` | mark a script as written from its flow; refuses one that doesn't follow it |
| `qagaze plan` | what a run would test and skip, and what it needs from you |
| `qagaze run` | start the app, run the scripts, collect the evidence (`--strict` for CI, `--fail-fast` while building) |
| `qagaze crawl` | follow the links from the start page: screenshots, broken links, page errors |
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
- Developed and tested on Linux. macOS should work but is untested. The installer and the `qagaze` command are shell scripts,
  so Windows would need WSL, which is untested too.
- Scripts use Playwright's `page` and `expect`, but not its test runner: no `test()` blocks, no `toHaveScreenshot`.
- `qagaze crawl` never signs in and doesn't open collapsed menus, so it can miss the pages behind them. It lists those menus,
  and you can add the pages with `--start`.
- No video. Flows that failed keep a Playwright trace, which `npx playwright show-trace` opens.
- The verdict is as good as the agent that looks at the screenshots. The scripted checks don't depend on it.

## Learn more

- [Guide](docs/GUIDE.md): setup, writing flows, reading the report, configuration, CI, troubleshooting
- [Playbook](templates/qagaze/AGENTS.md) and [handbook](templates/qagaze/PRACTICES.md): what your agent follows
- [Contributing](CONTRIBUTING.md): how to work on QAGaze, and [how to report a bug](CONTRIBUTING.md#report-a-bug)
- [Changelog](CHANGELOG.md): what changed in each version

<p align="center"><sub><a href="LICENSE">MIT licence</a></sub></p>
