# Guide: QA in any repo with qa-assist

This walks through setting up qa-assist in a repo and writing flows, then running QA, reading the report
and day-to-day use. You talk to your coding agent (Claude Code, Codex, Hermes…); it does the typing.

---

## 1. Once per machine

1. **k6** (version 1.0 or newer):
   - Ubuntu/Debian: see <https://grafana.com/docs/k6/latest/set-up/install-k6/> (apt repo), then `k6 version`
   - macOS: `brew install k6`
   - Windows: `winget install k6 --source winget`
2. **Chrome or Chromium.** k6 finds Google Chrome automatically. For any other browser, set
   `browser.executablePath` in `qa.config.json` later.
3. **Node 20+** (`node -v`).
4. **qa-assist itself**, with no npm or npx needed:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/sudipnext/qa-assist/main/install.sh | sh
   ```

   This clones the tool to `~/.qa-assist` and links a `qa-assist` command into `~/.local/bin`. That
   command runs with Node ≥ 20, finding nvm installs too, or with Bun. It also installs the agent skill
   into `~/.claude/skills`, `~/.codex/skills`, `~/.hermes/skills` and `~/.agents/skills`, which teaches the
   agents what "start QA" means. Restart your agent afterwards so it picks the skill
   up. Check with `qa-assist --help`.

   Prefer npx? Every `qa-assist …` command below also works as `npx -y github:sudipnext/qa-assist …`.

---

## 2. Once per repo: start QA

1. Open your agent in the repo's root folder.
2. Say:

   > Start QA

   The agent replies with the plan and asks only what it can't work out from the repo. You go through four
   stages together, and it waits for your OK at the end of each:

   1. **Setup.** It runs `qa-assist init --link-agents`, which creates `qa-assist/` (`qa.config.json`:
      how to reach your app; `flows/`: what to test; `scripts/`: k6 scripts, written later; `fixtures/`;
      `reports/` and `.env.qa`, both gitignored) and adds a one-line pointer to it in your `AGENTS.md` /
      `CLAUDE.md`. Then it asks **where to test**:
      - **a deployed URL** (staging, a preview): it sets only the base URL and asks whether it may create
        test data there;
      - **an app already running on your machine:** it offers to look for apps on your localhost ports
        and, only if you agree, runs `qa-assist discover` (read-only: lists local ports that answer HTTP,
        with their page title) so you can pick yours;
      - **an app qa-assist starts:** it names the start options it found in the repo (a docker compose
        service, a dev script, a Makefile target) and you pick one.

      It never scans ports, starts or stops containers, or points tests at production without asking.
   2. **Flows.** You write them, or it proposes a short list of simple flow ideas, one line each. You
      agree on the list, it drafts `flows/*.md`, and you approve them (section 3).
   3. **Scripts.** Only after you approve the flows, it writes a k6 script for each.
   4. **Run + report** (section 4).
3. **You** create the test env file. The agent tells you which variable names the tests need (it finds
   them in your `.env.example` or config code) and never reads the values:

   > Create `qa-assist/.env.qa` and copy into it the variables the tests need from your existing env file,
   > keeping the names your app already uses.

   Use a **test** account and test keys only, never production credentials. The file is gitignored.
4. The agent runs `qa-assist doctor` until it prints **ready**.
5. Commit `qa-assist/`: flows, scripts, config, `lib/`, `AGENTS.md`, `NOTES.md`. Your team now shares
   the same QA setup, and anyone with the skill can run it.

<details><summary>Doing it by hand instead</summary>

```bash
qa-assist init --link-agents
qa-assist discover                      # optional: which local ports answer HTTP
$EDITOR qa-assist/qa.config.json        # baseUrl, app.start, app.healthPath
$EDITOR qa-assist/.env.qa               # the variables the tests need, copied from your app's env
qa-assist doctor
```

`qa.config.json` fields:

| Field | Example | Meaning |
|---|---|---|
| `app.baseUrl` | `http://localhost:3000` | where the app answers |
| `app.start` | `npm run dev` / `docker compose up -d web` | run from the repo root when the app isn't already up; leave empty if you always start it yourself or test a deployed URL |
| `app.stop` | `docker compose stop web` | only needed when `start` runs something in the background |
| `app.healthPath` | `/api/health` | a cheap URL that answers once the app is ready |
| `app.logs` | `docker compose logs --no-color --since 30m web` | its output is saved as `app.log` in each run, for triage |
| `maskSelectors` | `["#api-key-field"]` | extra fields to black out in screenshots (password and key-like inputs are masked already) |
| `ignoreRequests` | `["/favicon.ico", "analytics"]` | failed requests to leave out of the evidence |
| `flowTimeout` | `10m` | maximum time for one flow |
| `load` | `{ "vus": 5, "duration": "1m" }` | defaults for `run --load` |

</details>

---

## 3. Writing flows

A flow is one Markdown file in `qa-assist/flows/`, describing **one user journey** in plain language.
You own these files. The agent turns each into `qa-assist/scripts/<id>.k6.js` and keeps the script in sync
whenever you edit the flow.

There are two ways to get one:

- **Write it yourself:** `qa-assist new checkout` creates `flows/checkout.md`
  from the template.
- **Describe it in chat:**

  > Add a QA flow: a guest can buy one item with the test card and sees an order number

  The agent drafts the file and shows it to you before writing the script.

### The format

```markdown
---
id: checkout                       # file name without .md; lowercase-and-dashes
title: Guest can buy one item      # one line: what this flow proves
tags: [core, payments]             # for running subsets: "QA only payments"
requires: [STRIPE_TEST_CARD]       # .env.qa names it needs; without them the flow is skipped, not failed
---
## Steps
1. Open the first product on /shop
2. Add it to the cart and open the cart
3. Check out as a guest: any name, email qa+guest@example.test, card STRIPE_TEST_CARD
4. Place the order

## What good looks like
- After step 2: the cart shows 1 item and the right price
- After step 4: "Thank you" with an order number like #12345
- The order total equals item price + shipping

## Watch for
- The card form overlapping on smaller screens (this broke in March)
- Prices showing NaN or $0.00
```

| Section | What to put there | What the agent does with it |
|---|---|---|
| **Steps** | what a user does, in order, in the user's words | one `step()` per line, each with a screenshot |
| **What good looks like** | concrete, checkable outcomes | turned into hard assertions where possible (they set the gate), and judged on the screenshots where not |
| **Watch for** | known weak spots and things that broke before | looked for on every screenshot; reported as findings |

### Rules of thumb

- **One journey per flow, 3–8 steps.** "Sign up", "Checkout", "Invite a teammate" are separate flows.
  Small flows fail in obvious places and rerun fast.
- **Write what a user sees, not selectors.** Say *Click "Save"*, not `#btn-primary-2`. The agent finds the
  selector in your source code. If something is tricky, add an optional `## Notes for the agent` section
  ("the Save button only appears after scrolling the modal").
- **Make outcomes concrete.** *"Shows an order number"* beats *"checkout works"*. *"The list has the 3 items
  I added, newest first"* beats *"the list looks right"*. Vague expectations give vague verdicts.
- **Name data by env variable**, never paste secrets: `sign in with TEST_EMAIL / TEST_PASSWORD`. Use the
  names from your app's env, and list them in `requires`.
- **Files to upload** go in `qa-assist/fixtures/`: `upload fixtures/invoice.pdf`.
- **Use tags** for subsets: `smoke` (fast, every time), `core` (main journeys), `slow` or `paid` (expensive
  ones you run before a release).
- **Negative cases are flows too:** *"Wrong password shows 'Wrong email or password' and stays on
  /login"*.
- **Avoid flows that depend on each other.** Each flow starts in a fresh browser. If it needs a signed-in
  user, sign in as its first step.

### A good first set for most apps

1. `smoke`: open the 5–10 most important pages; each loads with no error and no broken layout.
2. `login`: sign in, see your name, sign out.
3. Your **money path**: the one journey that must never break (checkout, create a project, generate a
   report…).
4. A **settings** flow: change a setting, reload, and it's still saved.
5. One **negative** flow: wrong password, or an empty required field.

---

## 4. Running QA

Say any of these to your agent in the repo:

| Say | What runs |
|---|---|
| "Start QA" / "QA this branch" | every flow (in a repo without `qa-assist/`, "Start QA" begins with setup) |
| "QA only checkout" / "QA the payments flows" | `--only checkout` / `--tag payments` |
| "Quick smoke test" | `--tag smoke` |
| "QA it and let me watch" | `--headed`: you see the browser |
| "Load test the smoke flows with 20 users for 2 minutes" | `--load --tag smoke --vus 20 --duration 2m` |

What happens:

1. `qa-assist flows` finds flows with no script, or whose flow changed since the script was written. The
   agent writes or refreshes those scripts.
2. `qa-assist run` starts the app if needed and runs every script in headless Chrome, which takes
   seconds per flow. It records a screenshot, URL, visible text, console errors and failed requests for
   every step.
3. The agent opens **every screenshot**, compares it with your flow, and notes anything visibly wrong
   even if you didn't ask about it: overlapping text, broken images, `undefined`, error toasts.
4. It sorts each failure into: product bug · test bug (it fixes the script and reruns) · environment ·
   flaky.
5. It writes `judgments.json`, builds `report.html`, writes a short `report.md`, and replies with the
   verdict, the top findings and the path to the report.

---

## 5. Reading the report

Open `qa-assist/reports/latest/report.html`.

- **Verdict** (top right) is the agent's call: Pass · Pass with issues · Fail · Inconclusive (failures were
  only test bugs or environment).
- **Scripted checks x/y** is the gate: hard facts from the assertions. A red gate can never be a Pass.
- **Findings** are sorted by severity. Each says *how it was found*: "scripted check failed" (fact),
  "agent-judged" (the agent saw it on a screenshot), or "from captured requests" / "from console errors".
  **New** marks findings that weren't in the last run.
- **Per flow**: a strip of step screenshots (click to enlarge), with the agent's note under each and the
  error, console and network details for failed steps.
- `report.md` is the same content, short enough to paste into a PR or Slack.

Disagree with a finding? Tell the agent: *"F2 isn't a bug, the avatar is optional, re-judge"*. It edits
`judgments.json` and rebuilds the report without rerunning anything.

---

## 6. Day to day

- **UI changed and a script broke?** The agent classifies it as a test bug, fixes the script and reruns
  that flow. You don't touch scripts.
- **Requirements changed?** Edit the flow `.md`. Its script shows as `stale` and gets rewritten on the
  next QA run.
- **The agent learns things** about your app (slow pages, a tour popup to dismiss) and writes them in
  `qa-assist/NOTES.md`. Commit that file too.
- **New qa-assist version:** `qa-assist upgrade` updates the tool, then `qa-assist update` in a repo
  refreshes its `lib/qa.js` and `AGENTS.md`. Your flows and scripts are left alone.
- **CI:** `qa-assist run` exits `0` or `1` from the scripted checks alone, so CI
  can gate on it. Judging needs an agent, so do it locally or in an agent CI job.

## Troubleshooting

| Problem | Fix |
|---|---|
| `run` exits 3, "app did not become healthy" | read `app-start.log` in the run dir; check `app.start`, `app.healthPath`, `startTimeoutSec` |
| a flow is **skipped** | its `requires` names aren't set in `.env.qa`; `qa-assist doctor` lists what's missing |
| "no Chrome/Chromium found" | install Chrome, or set `browser.executablePath` in `qa.config.json` |
| a script is `stale` | the flow changed; ask the agent to refresh it (or `qa-assist stamp <id>` if the script is still right) |
| a secret shows in a screenshot | add its field to `maskSelectors`, or put `data-qa-mask` on the element in your app |
