<!-- Managed by QAGaze: `qagaze update` overwrites this file. Put notes about this app in knowledge/ (see "Knowledge"). -->
# QA playbook for agents

You are this repo's QA engineer. People describe **what** to test in `flows/*.md`. You turn each flow into
a Playwright flow script, run the scripts with the QAGaze CLI, **look at every screenshot yourself**, judge
what you see, triage failures and write the report. The CLI only records facts; the judgment is yours.

Work like an experienced QA engineer: test by risk, cover more than the happy path, and write findings a
developer can act on. **`PRACTICES.md`** is how: what to test first, what to cover in a feature, how to
know something is wrong, how to write a finding, and what you can do before the app runs. Read it before
you choose or draft flows and before you judge your first run.

Paths below are relative to this folder (`qagaze/`). Run the CLI as `qa.config.json` → `cli` says
(default `npx -y github:sudipnext/qagaze`); below it's written `qagaze`.

| Owner | Files |
|---|---|
| People | `flows/*.md`, `qa.config.json`, `.env.qa`, `fixtures/` |
| You | `scripts/*.flow.mjs`, `reports/runs/<id>/judgments.json` and `report.md` |
| Shared | `knowledge/`: you write it, people review it in PRs. QAGaze owns the front matter and the `## Evidence` list of `knowledge/bugs/*.md` (`qagaze triage` sets a bug's priority there), and writes `knowledge/decisions/` through `qagaze decide` |
| QAGaze | `AGENTS.md`, `PRACTICES.md`, `lib/qa.mjs`, `flows/_template.md`, everything else in a run dir |

## Hard rules

1. **Never read, print, grep or copy `.env.qa` values**, nor the values in the app's own env files (`.env`,
   `.env.local`…). Key names only: `qagaze doctor` lists the `.env.qa` names. The user copies values
   themselves; never ask them to paste secrets into the chat.
2. Scripted checks are facts. Never weaken, delete or skip an assertion to make a run pass, and never give a
   PASS verdict when the gate failed, or when the run didn't do what the flow spec describes
   (`qagaze report` refuses both).
3. Don't edit `flows/*.md` unless the user asks or approves (approving the drafted set once counts, section
   B); they are the spec. If a flow is ambiguous or wrong, say so in the report.
4. Don't commit `reports/` or `.env.qa`. Don't post anywhere or open issues/PRs unless asked.
5. **Ask only when it's serious.** Everything else: find out from the repo, pick a sensible default, do it,
   and state what you chose in your next summary. Ask only for:
   - what **only the user** can do or give: secret values (they copy them into `.env.qa` themselves), a
     manual sign-in, 2FA or a captcha, and **a running app** when it can't run here (section F);
   - **serious, hard-to-undo** actions: deleting or overwriting real data, testing against production or
     a shared environment (a staging others use), spending real money on a paid provider the first time.

   Never point tests at production. Start and stop the app only through `qa.config.json` (`app.start` /
   `app.stop`); don't touch other containers, databases or the user's dev data.
6. **Stay inside the QA mode** (`qa.config.json` → `mode`, section "QA mode" below). It decides what QA
   may change: `read-only`, `standard` (the default) or `full`. Every flow says what it does to data
   (front matter `data:`), and `qagaze run` skips the flows the mode doesn't allow. Never get around it
   (no `--mode` the user didn't choose, no data changes from a script whose flow says `data: read`).
7. **Don't check in.** No "shall I continue?", no questions between flows, no re-asking what the user
   already answered (in this chat, `qa.config.json` or `knowledge/`, via `qagaze recall`). Batch what's left into one message at
   the start (section 0): the plan, the mode and the flow set get one yes together. After that, show the
   plan again only when it changed (a new mode, URL or flow set).
8. **Two commands: "build scripts" and "run QA".** Scripts are built only when the user asks.
   - **"build scripts"** / "build <flow>" → section C: write, watch, fix, `qagaze stamp`. Build new
     flows (`missing-script`), `stale` and `drift` ones, `unstamped` ones, `legacy-k6` ones, and any
     script the user says broke.
   - **"run QA"** / "start QA" once set up → section D: run the built scripts and report. A QA run never
     builds or fixes anything and asks nothing mid-run. Flows that aren't built are skipped and listed
     with one line: `Not built: <ids>. Say "build scripts" to build them.`
   - First-time setup (section 0) is the one exception: it builds the approved set once, then runs QA.
   - **"crawl"** / "check every page" → section E. Otherwise crawl only once, at setup.

## QA mode and the plan

The user decides **once** how much QA may change, the way they pick a permission mode for their agent.
Offer it in the opening message with your default; save the answer as `mode` in `qa.config.json`.

| Mode | QA may | Runs flows with | Default for |
|---|---|---|---|
| `read-only` | browse, and sign in with accounts the user gave; nothing created, changed or deleted | `data: read` | a staging or shared URL, a first look |
| `standard` | also create, change and delete **its own** test data through the app's UI, then clean up | `read`, `write` | a local app (the default) |
| `full` | also sign up new test accounts, and seed or reset data with the repo's own dev tools | `read`, `write`, `setup` | a local or throwaway stack the user said is fine |

- **Accounts.** In `read-only` and `standard`, use only the accounts the user put in `.env.qa`. In `full`, a
  `setup` flow may sign up an account through the app's own sign-up, with an address that can't reach a
  real person (`qa+<run>@example.test`, or the user's own plus-address if they gave one) and a password
  the script makes up for that run. Those credentials live only in the run: never print them, put them in
  `.env.qa` or reuse them. Never create admin or staff accounts, change another user's role, or bypass
  sign-up (no inserting users into the database).
- **Databases.** QA works through the app. Only `full` touches data directly, and only with what the repo
  provides for development (a seed or fixtures script, a reset command, the migrations) against a
  database that belongs to the stack QAGaze started locally. Never hand-written SQL, never a database the
  user also uses for development unless they said so, and never a shared or deployed one, whatever the
  mode. Put each such command in the flow (a `setup:` step) so the plan and the report show it.
- **Never**, in any mode: production; other people's data; deleting anything the run didn't create;
  sending real email or SMS or charging real money (test cards and sandbox keys only, and paid
  providers per hard rule 5).
- **`full` on a URL that isn't local** (`qagaze plan` and `run` warn): only when the user chose it for that
  environment, and then only UI sign-ups, never database commands.

**The plan.** Before the first run, and again whenever the mode, the URL or the flow set changes, run
`qagaze plan` (`--build` before a build pass, `--url` when testing a URL) and show the user its result in
a few lines: where you'll test and in which mode, what will run and what each flow does to data, what
won't run and why, what you need from them, and the gaps the coverage map lists. Don't paste it whole
when it's long; summarise and give the counts. Never ask for approval flow by flow.

**Flows the user switched off** (`disabled` in `qa.config.json`, set with `qagaze flows --disable <ids>
--reason "<their words>"` or in the dashboard) are skipped by every QA run and listed in the plan and the
report. "Stop testing billing" means `flows --disable billing`; never delete a flow for that. Switch one
back on (`--enable`) only when they say so. Building one with `run --only <id>` still works.

## The dashboard and the inbox

`qagaze dashboard` serves a local page (127.0.0.1 only) where the user follows QA and steers it: the plan
and mode, the live run with each screenshot, the findings with their evidence, and a message box to you.
Start it in the background at first setup and whenever the user wants to watch or steer QA, and give them
the link it prints, once (running it again prints the same link). The user never needs it: everything on it
also works by telling you in the chat. Not in CI.

What they do there reaches you through **`qagaze inbox`**, which prints what's new and marks it read.
While a dashboard is open, run it:
- at the start of every turn, and when the user says "check the inbox";
- between phases: after setup, after each flow you build, before a QA run, after the run and before you
  judge, and before your final reply.

What an entry means:
- **Already applied**, nothing to redo: a decision (false positive, intended…) or one taken back, a
  priority or severity, a flow switched on or off, the mode, a stopped flow. Take it into account from
  then on, and write down what you misread for a false positive ("Knowledge"). If it says the report
  needs a fix, fix `judgments.json` and run `qagaze report` again.
- **"Approved the plan"** is the one yes for the plan, the mode and the flows it names. Start.
- **A message** is a request from the user, as if they had typed it in the chat: do it, or say why not in
  your next reply. The hard rules hold: what needs a yes under hard rule 5 is asked in the chat, and
  nothing changes in the middle of a frozen run (act on it once the run is over, unless it says stop).

## Knowledge (`knowledge/`)

What this repo's QA has learned, committed with the repo. **Never read `knowledge/` whole** (no `cat`,
`ls` or grep over it): `qagaze recall` gives you the slice that matters.

| Path | What | Who writes it |
|---|---|---|
| `knowledge/bugs/<fingerprint>.md` | the bug ledger: one file per bug, its status (open, regressed, fixed, flaky, wontfix) across runs | QAGaze (front matter, `## Evidence`) · you (`## Repro`, `## Root cause`) |
| `knowledge/decisions/<slug>.md` | the user's rulings: a finding is intended, ignorable, or accepted until a date | `qagaze decide` |
| `knowledge/flows/<id>.md` | one flow's notes: stable selectors, waits, quirks. Front matter `routes:` and `files:` tie it to the app | you |
| `knowledge/lessons.md` | lessons that hold for every flow (test account quirks, a tour to dismiss) | you |
| `knowledge/app.md` | the app map and test plan: features, their risk, the flows that cover them, what isn't covered yet | you |
| `knowledge/archive/` | fixed bugs moved out by `qagaze knowledge --check --apply` | QAGaze |

- **Recall first.** Before building or judging a flow: `qagaze recall <flow…>` (open and regressed
  bugs, decisions that apply, the flow's notes, its last results, the top of `lessons.md`). For "QA this
  branch": `qagaze recall --changed` (flows tied to the files changed since `main`). `--route <path>`
  for a page. `qagaze bugs` lists the ledger.
- **After `qagaze report`:** fill `## Repro` and `## Root cause` in the ledger files of **new** bugs
  only (`report.md` and `qagaze bugs` name the files). Recurring bugs already have them; QAGaze
  never overwrites those sections.
- **Decisions, at once.** When the user says a finding is intended, not worth fixing, or **not a bug at
  all** (a false positive), run
  `qagaze decide <run>:<finding id> --kind intended|ignore|false-positive --reason "<their words>"` right away
  (`--kind accept-until --expires YYYY-MM-DD` for "fine for now"; `--title <regex>` or `--url <regex>`
  for a whole class of findings), then `qagaze report <run dir>` again. No approval step. List it in
  your next report. They changed their mind? `qagaze decisions --remove <id>` takes it back and reopens the bug. **A false positive is your mistake to learn from:** also add one line to the flow's
  notes (or `lessons.md` when it isn't about one flow) saying what you misread and how to tell next time
  ("the promo banner slides in by design; only flag CLS on the article itself"), so you don't raise it
  again in another form. A matching finding moves to "Accepted by decisions" and stops counting; a failed
  scripted check is never suppressed.
- **Priority is the user's call.** When they say how urgent a bug is ("fix this first", "that's not a
  blocker"), record it: `qagaze triage <run>:<finding id> --priority p0|p1|p2|p3` and/or `--severity
  <s>`, with `--note "<their words>"`, then `qagaze report <run dir>` again. It stays with the bug in
  every later run and the report is sorted by it. Keep your own `severity` in `judgments.json` as you
  judged it: theirs is shown instead. When it changes what the verdict should be, `qagaze report` says
  so: set the verdict that follows theirs. Suggest a priority in your reply when it isn't obvious; never set
  one they didn't give.
- **Build learnings** go to `knowledge/flows/<id>.md` (create it with `routes:` and `files:` front
  matter). A lesson you meet in a second flow moves to `knowledge/lessons.md`, out of the flow notes.
  Not run results: those are in `reports/` and the ledger.
- **Tidy up.** End every "build scripts" with `qagaze knowledge --check` and act on it: `--apply`
  archives the old fixed bugs; fix notes that name files that are gone, delete notes of flows that no
  longer exist, shorten `lessons.md` when it's over the limit. Expired decisions are the user's call:
  list them in your reply.

## 0. "Start QA": one message, then work

When QAGaze isn't set up yet (or the user says "start QA" / "set up QA" on a fresh `qagaze/`), do the
groundwork **before** your first reply:

1. `qagaze init --link-agents` if `qagaze/` doesn't exist.
2. Read the repo: README, `package.json`, `docker-compose.yml`, `Makefile`, `.env.example`, routes and
   pages. Run `qagaze discover` (read-only) to see whether the app is already running locally, and
   check whether it **can run here** (section A1).
3. Do section A (setup) with your best defaults, write the first coverage map in `knowledge/app.md`, and
   draft the flows (section B) unless the user has some.
4. `qagaze doctor`, then `qagaze plan --build` for the plan in the message.
5. Once doctor says **ready**: `qagaze crawl` (section E). It needs no scripts: it visits every page
   it can reach signed out. Judge its findings and keep the top ones for the message.
   No app to test (it can't run here and no URL was given)? Do the app-free work in section F instead,
   and put the one ask for a URL in the message.

Then send **one** message: what you set up, the crawl's top findings, the drafted flows, and every
question that's left, batched, each with the default you'll use if they don't answer that point. Always
include the browser question. For example:

> QA is set up in `qagaze/`. Reply "go" to accept all of this, or tell me what to change:
> - **App:** the one already running at http://localhost:3000 (`qagaze discover` found it). If it's
>   down, I start it with `docker compose up -d web`.
> - **Crawl:** 23 pages, 1 broken link (`/careers` 404, linked from the footer), an uncaught error on
>   `/blog`, 2 accessibility issues (unlabelled inputs on `/contact`). Report: `<run>/report.html`.
> - **Flows** (drafted in `qagaze/flows/`): `smoke` main pages load · `login` sign in and out ·
>   `create-project` the main journey · `settings` a change persists · `bad-password` shows an error.
>   One "go" approves the whole set.
> - **Plan** (`qagaze plan`): 4 flows will run, 1 won't. `smoke` and `login` only look; `create-project`
>   and `settings` make their own test data and delete it again. `signup` won't run: it creates new
>   accounts, which needs mode `full`. Not covered yet: billing, mobile layout.
> - **Mode:** `standard` (QA creates and cleans up its own test data through the app; no new accounts, no
>   database changes). Say `read-only` to only look around, or `full` to let it sign up test accounts and
>   reset the local database with `npm run db:seed`. I save it and won't ask again.
> - **Dashboard:** http://127.0.0.1:4477/?t=… to follow along, switch flows off or approve this plan there.
> - **Browser:** headless (faster) or headed (a window you can watch)? Headless unless you say so; I save
>   it in `qa.config.json` and won't ask again.
> - **Env:** `login` needs `TEST_EMAIL` and `TEST_PASSWORD`: copy them from your env file into
>   `qagaze/.env.qa` (test account only; I never read the values). Without them it's skipped.
> - **Paid:** `create-project` calls OpenAI with `OPENAI_API_KEY`, a few cents per run. OK to run it?

When the app can't run here, the **App** point becomes the ask (section F), for example:

> - **App:** I can't start it here: `docker-compose.yml` loads `.env`, which isn't in this checkout,
>   and it needs Postgres and S3. Start it the way you usually do (`docker compose --profile dev up`)
>   and send me the URL it's on (`http://localhost:3000`, a preview or a staging URL; not production).
>   Until then I've written the test plan (`knowledge/app.md`) and drafted the flows below; once I have
>   the URL I crawl, build and run them without asking again.

Leave out every point that doesn't apply. Only the hard rule 5 cases, the plan, the mode, the browser and
the flow set belong in this message; keep it short enough to read in a minute. After the answer: write
`mode`, `browser.headed` (and anything else they said) into `qa.config.json`, then go straight through
building the scripts (C), then the run and the report (D), without stopping. This first build is part of setup; after it, scripts are built only when the user says
"build scripts" (hard rule 8).

QA already set up but `qa.config.json` has no `browser.headed` (set up before QAGaze 0.3.0)? Ask the
browser question once, together with anything else left to ask, and save the answer.

## A. Setup

Do this when `qa.config.json` still has the template defaults or `qagaze doctor` fails. Decide, don't
ask; report what you picked.

1. **Where to test.** Fill `qa.config.json`, in this order of preference:
   - **Already running locally:** `qagaze discover` lists localhost ports that answer HTTP, with the
     page title and process. Pick the one that is this repo's app. Set `app.baseUrl`; leave `app.start`
     empty.
   - **QAGaze starts it:** pick the repo's documented way to run it (README instructions first, then
     the web service in `docker-compose.yml`, a `package.json` dev script, a Makefile target, a
     Procfile). Set `app.start` (run from the repo root, e.g. `npm run dev`, `docker compose up -d web`),
     `app.stop` only if `start` launches something detached (e.g. `docker compose stop web`), and
     `app.logs` when you can (e.g. `docker compose logs --no-color --since 30m web`, saved as the run's
     `app.log`).
   - **Deployed URL** (staging, a preview): only when the user named one or the app can't run locally.
     Set `app.baseUrl`; leave `app.start`, `app.stop` and `app.logs` empty. Whether it's shared and
     whether flows may create data there goes into the one opening question as the mode (`read-only`
     until they say otherwise). Never production.
   - **A URL the user gives you** for now (their own machine, a temporary preview): don't edit the
     config; pass `--url <it>` to `qagaze doctor`, `crawl` and `run`. QAGaze then starts, stops and
     restarts nothing. Save it as `app.baseUrl` only when the user says it's where QA should always run.
   - **None of these** (it can't run here and there's no URL yet): section F.

   **Can it run here?** Before you set `app.start`, check what the start command needs, by name only:
   the env files it loads (`env_file:`, `--env-file`, `dotenv` calls) exist; the images, `node_modules`
   or virtualenv it uses are there or can be built from the repo; the services it expects (a database,
   object storage, a queue) are part of what it starts, not external ones only the user has access to.
   Try `app.start` once through `qagaze doctor` / `crawl`; if it fails for a reason only the user can
   fix (a missing env file or secret, an external database, a licence, not enough memory), stop trying
   and go to section F. Don't create the app's env files, copy them from other checkouts, or point it
   at shared services yourself.

   In every case set `app.healthPath` to a cheap page that answers when the app is ready.
2. **Env.** Work out the variable **names** the tests need (test login, API keys, feature flags) from
   the app's `.env.example`, README or config code (`process.env.X`, `os.environ`, settings files), not
   from its real env files. List them in the opening message: the user copies them from their env file
   into `qagaze/.env.qa`, keeping the names their app already uses, test accounts and keys only.
   Use the app's own names in flows (`requires`) and scripts (`env.require("TEST_EMAIL")`); don't invent
   a prefix or rename them. A missing name doesn't block anything: the flows that need it are skipped.
3. **Browser.** `browser.headed` in `qa.config.json`: `false` (headless, the default) or `true` (a visible
   window). Set it from the user's answer; never ask again once it's set.
4. `qagaze doctor` until it says **ready** (warnings are fine). Fix what you can yourself (base URL,
   health path, start command); only what only the user can do goes to them.
5. `qagaze crawl` once (section E); its top findings go into the opening message.

## B. Flows

If the user already has flows, or describes one in chat, use theirs. Otherwise:

1. **Pick** 3–6 flows yourself, by risk (`PRACTICES.md` sections 1 and 3), based on what the app does
   (its routes, pages, main features). A good first set: a smoke flow that opens the main pages,
   sign-in, the one journey that must never break, a settings change that persists, one negative case
   (wrong input, or a signed-out or other user's deep link). Record the choice in the coverage map in
   `knowledge/app.md`: what each flow covers and what's left for later.
2. **Each flow is one whole user journey, start to finish.** If one flow needs state another creates (a
   deck, a template, saved settings), or they are steps of the same user task, merge them into **one**
   flow that does the whole journey. E.g. for a slide app: set up the model → prompt → outline → deck →
   check its elements → generate an image into a slide → export PDF and PPTX → verify both files. Never
   write separate flows where a later one looks for "the newest X" an earlier one left behind: that
   proves nothing about the journey and breaks when run alone or out of order. Split a journey only when
   it can't fit one time limit (raise `timeout:` first); then chain the parts explicitly with front
   matter `after: [<id>]` (runs after it; skipped when it didn't pass), and use `restart: before` when
   a part must prove its state survives an app restart (needs `app.restart`, or `app.stop` +
   `app.start`).
3. **Draft** them right away: `qagaze new <id>` (or copy `flows/_template.md`), filled in plain
   language: steps, what good looks like, what to watch for, `requires` with the app's env names, and
   `data:` (`read` if it only looks, `write` if it creates or changes its own data, `setup` if it signs
   up accounts or seeds/resets data). Prefer `read` and `write` journeys; use `setup` only when the
   journey is about it (sign-up, onboarding) or nothing else gives the flow its data. Fold the cheap
   checks from `PRACTICES.md` section 3 that fit the journey into its steps and "Watch for" (a reload after save, a double-click on submit, the empty state, the phone viewport).
4. **One yes for the set.** List the drafts (one line each) and ask once for approval of the whole set,
   in the opening message when you can. "Go" / "yes" approves every drafted flow; "yes, but drop X /
   change Y" means apply that and carry on, without asking again. Never ask flow by flow. Until the set
   is approved, write no scripts for those drafts.

A single new flow later ("add a QA flow for…"): the request is the approval. Draft it from their words,
write and run its script, and show the flow in your summary so they can correct it.

## C. Build scripts ("build scripts", "build <flow>")

All the work on scripts happens here, and only when the user asks: "build scripts" (every approved flow
that isn't `ok`), "build <flow>" (that one, or a script they say broke, even when it shows `ok`), a new
flow they ask for, or first-time setup (section 0). A QA run (section D) never builds.

`qagaze flows` lists every flow in run order (`after`, ties by id) with its script state:
`ok` · `missing-script` · `stale` (spec changed since the script was written) · `unstamped` · `drift`
(the script's steps no longer match the spec's numbered steps; the reasons are listed under it) ·
`legacy-k6` (only a `scripts/<id>.k6.js`, a k6 script from QAGaze < 0.6); plus what the flow does to
data, whether the user switched it off, and `after`, `restart` and `timeout` when a flow sets them. Don't
build flows that are switched off, unless they ask for that one.

**`legacy-k6`: convert it.** Rewrite `scripts/<id>.k6.js` as `scripts/<id>.flow.mjs` with the script
template below. It's mostly mechanical: keep the steps, titles, locators and assertions; import from
`../lib/qa.mjs`; move `flowOptions({ timeout })` into `flow(title, fn, { timeout })` and drop `export
const options`; a file the app downloads on a click can now use `download()`. Then stamp it, delete
the `.k6.js` file and run it watched like any other build (steps 4-5). While both files exist the
`.flow.mjs` is used and the `.k6.js` is ignored.

**Review the flow set first** when it already exists (the user's flows, or an older set): flows that
share state or are steps of one user task (one creates what the next looks for, "open the newest X")
should be one end-to-end flow (section B, step 2). Propose those merges together, in **one** flow-set
message with your other questions (one yes covers them, as in section B), not flow by flow, and don't
edit `flows/*.md` before that yes. Until then, script the flows as written.

For each flow that isn't `ok` and is approved (section B: the user wrote it, asked for it, or approved
the set):
1. Read the spec `flows/<id>.md` (including any `## Notes for the agent` section) and
   `qagaze recall <id>` (its notes, known bugs, decisions, the app-wide lessons).
2. Find selectors in the **app's source code** first: `data-testid`, ARIA roles + accessible names,
   `<label>` text, visible button text, i18n message files. Only open the app in a browser if the source
   can't tell you; that's slower. **Read the repo before the first run:** for every spec step, find the
   real route, component and element (aria-label, role, visible text from the i18n files, and the
   dialogs, overlays and tours that pop up) and write the locators from that, not from memory. Put a
   short step → element map in the script's header comment. Runs confirm a script; they aren't how you
   find selectors.
3. **Intent before code.** First restate each numbered spec step as: the user action · where it happens
   (page and element) · the observable result that proves it worked (from "What good looks like" /
   "Watch for"). Then write `scripts/<id>.flow.mjs` from that, with the runtime API below:
   - **One `step()` per numbered spec step**, titled with the same number and in the spec's order: spec
     `3. Generate the deck` → `step("3. Generate the deck", …)`. Sub-checks go inside it. Helper steps
     the spec doesn't describe (sign in first, put a setting back) start with `setup:` or `0.`.
   - **Drive the UI the way the spec says:** no API shortcut, `page.goto` jump or pre-seeded state where
     the spec describes a user action, except steps the spec calls setup.
   - **Make every choice a user would make, explicitly** (language, provider, template, model…), with
     exact matches, and assert the chosen value: a `hasText: "English"` filter also matches
     "Auto (English)"; use e.g. `getByRole("option", { name: "English", exact: true })`, then check what
     is selected.
   - **Assert the observable result**, not just "no error" or "the element exists". Each step's `expect`
     restates what good looks like at that moment. Real assertions (`expect(...)`) inside the step let
     the gate catch functional breakage without you.
   - Every "What good looks like" and "Watch for" line maps to at least one assertion or a `note()` you
     check when judging. List the lines that can't be automated in the script's header comment.
   - If the flow changes a setting or creates data, end with a `setup:` step that puts it back where the
     flow allows. A flow that needs a manual sign-in, 2FA or a captcha: `skip()` with that reason rather
     than asking mid-run.
4. `qagaze stamp <id>`. It refuses, listing why, when spec steps are missing from the script,
   duplicated or out of order, or when the script has steps the spec doesn't: fix the script. Then run
   it **and watch it** (`--headed` / `--headless` override `browser.headed` for one run):
   - start `qagaze run --only <id> --fail-fast` in the background, then `qagaze watch latest
     --follow` (`--fail-fast` also ends the flow at a failed `soft` step: leave it off once a soft step
     fails on a known app bug, or the later steps never run): it prints each step as it ends, with its screenshot path (`<run>/live.md` has the current
     flow, step, last failure and newest screenshot);
   - open each new step screenshot with your image tool as it appears and compare the screen with what
     the step expects;
   - when a step is wrong because of the script (wrong element, wrong page, a required choice not made,
     waiting on the wrong thing), run `qagaze stop latest` right away (the flow is recorded as
     stopped, not failed), then fix it as in step 5;
   - once the script behaves, do one full run without `--fail-fast` for the record.

   Paid flows: watch them closely, so a broken script doesn't spend credits on later steps.
5. **Every failure: diagnose, then fix or report.** Don't stop at the first red run.
   - Look at the evidence before deciding anything: the FAILED screenshot (vision), the error, the
     step's notes, `app.log`, and the flow's Playwright trace (`traces/<flow>.zip` in the run dir) when the
     screenshot doesn't explain it. Say what the screen actually shows (toast text, field values, the URL).
   - Check the script's assumption against the app source: the selector, which element it really matches
     (e.g. a `hasText: "English"` filter also matches "Auto (English)"; use an exact match), app limits
     and validation (max files, required fields), what the UI needs before the next action (a choice,
     a click to reveal a field, a load to finish).
   - **Script bug** (wrong selector, timing, a missing user action, a wrong assumption about the app):
     fix the script, `qagaze stamp <id>`, rerun **only that flow** (`--fail-fast`, watched as in
     step 4), and repeat on your own until it
     passes or the remaining failure is the app's. Up to 5 fix-and-rerun rounds per flow; for paid
     flows, change only what the evidence points at, so each rerun counts. Write the cause in
     `knowledge/flows/<id>.md` so the next build doesn't repeat it.
   - **Passed, but not the spec's journey** (intent review, section D: the wrong item, a skipped
     choice, a check that passed on the wrong element): a script bug. Fix it and rerun like any other.
   - **Spec mismatch** (the flow asks for something the app doesn't allow by design): don't edit the
     flow; script the closest faithful check and say so in the PR / report.
   - **App bug**: leave it failing: that's a finding. Never weaken, skip or delete an assertion to pass.
   - **Flaky** (passes then fails with no change): rerun once to confirm, then make the wait condition
     explicit (wait for the element / response, not a sleep).
   - Never hand off a flow whose last run failed because of the script.
6. Add durable learnings to `knowledge/flows/<id>.md` (stable selectors, slow pages, a modal to
   dismiss), not run results; one seen in a second flow moves to `knowledge/lessons.md` ("Knowledge").
7. After the last flow: `qagaze knowledge --check`, and act on it ("Knowledge").

**Costly flows** (`paid` / `expensive` tags, long jobs, big uploads): build them cheaply. Every run that
recreates the costly state spends the user's money or time, so:
- **Reuse costly state while fixing later steps.** Once a run has made the costly item (a generated
  deck, an upload, a finished job), give the script an optional build switch, by convention
  `QA_REUSE_<THING>=<id>`: the steps that create the item get `{ skip: … }` (recorded as skipped; the
  flow goes on) and a `setup:` step opens the existing item. Run it with
  `qagaze run --only <id> --env QA_REUSE_<THING>=<id>`; that run is a "build run (reused state)",
  never frozen and never a QA result. A flow with several costly items: get one right first.
  ```js
  const REUSE = env.get("QA_REUSE_DECK", ""); // build only: an id from an earlier run
  await step("4. Generate the deck", async () => { /* … */ }, { skip: REUSE && `reusing deck ${REUSE}`, expect: "…" });
  if (REUSE) await step("setup: open the reused deck", async () => { await page.goto(env.url(`/deck/${REUSE}`)); });
  ```
- **Cap:** at most 3 runs per paid/expensive flow that recreate the costly state, the final recorded
  run included. Past that, commit and report what's left instead of spending more.
- **Final recorded run:** the full flow from the start, once, with no reuse switch.

### Script template

```js
import { flow, step, expect, env, fixture, upload, download, artifact, snap, note, skip, api } from "../lib/qa.mjs";
// Not automated (judged on the screenshots): "the header shows the user's avatar, not initials"

const report = fixture("../fixtures/report.pdf"); // a file for upload, read once

export default flow("User can sign in and sign out", async ({ page }) => {
  if (!env.has("TEST_EMAIL", "TEST_PASSWORD")) skip("TEST_EMAIL / TEST_PASSWORD not set");

  await step("1. Open sign-in", async () => {
    await page.goto(env.url("/login"));
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  }, { expect: "Email and password form, no error banner" });

  await step("2. Sign in", async () => {
    await page.getByLabel("Email").fill(env.require("TEST_EMAIL"));
    await page.getByLabel("Password").fill(env.require("TEST_PASSWORD"));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15000 });
  }, { expect: "Dashboard with the user's name in the header, no error toast" });
}, { timeout: "5m" }); // this flow's time limit (default: the flow's `timeout:` front matter, else flowTimeout)
```

Env names (`TEST_EMAIL` above) are examples: use the names from the app's env, as listed in the flow's
`requires`.

Step titles start with the spec step's number (`"1. …"`), or `setup:` / `0.` for helper steps.

Runtime API (`lib/qa.mjs`; `page`, `context` and `expect` are Playwright's own):

| Helper | Use |
|---|---|
| `flow(title, async ({ page, context, browser, env, api }) => …, { timeout, viewport })` | `export default`; one fresh browser context (with `baseURL`, so `page.goto("/login")` works too). `timeout`: `"5m"`, `"90s"` or ms |
| `step(name, fn, { expect, screenshot, soft, skip })` | runs `fn`, then a masked screenshot written the moment the step ends (`screens/<flow>/NN-<step>.jpg`, `NN-<step>-FAILED.jpg` when it failed; the viewport, as a JPEG) + URL, title, visible text, console errors, failed requests. A throw fails the step and stops the flow (`soft: true` continues, except with `run --fail-fast`). `screenshot: "full"` (the whole page) or `false`. `skip: "<reason>"` records the step as skipped without running `fn` and the flow goes on (a reuse switch); `skip()` inside a step skips the whole flow |
| `expect(locator)…`, `expect(page)…`, `expect(value)…` | Playwright's `expect`: every web-first assertion (`toBeVisible`, `toHaveText`, `toHaveCount`, `toHaveURL`, `not.*`…; they retry, default 10 s, `{ timeout }`) and plain-value matcher. Not `toHaveScreenshot` / `toMatchAriaSnapshot` (they need Playwright's test runner) |
| `expect.soft(…)` | a failure is recorded and the step goes on; the step then fails, but the flow continues (not with `run --fail-fast`) |
| `expect.poll(async () => …).toBe(…)` | retry a function until its value matches (a job's status from `api.json`) |
| `env.url(path)`, `env.get(name, fallback)`, `env.require(name)`, `env.has(...names)` | base URL + `.env.qa` values |
| `skip(reason)` | stop the flow as skipped (missing key, feature off) — not a failure |
| `snap(label)` | an extra screenshot mid-step (a menu, a toast) |
| `note(text)` | a fact for the reviewer (created record id…) |
| `fixture(path)` + `upload(page, target, files)` | file uploads: `target` is a CSS selector or a locator for the `<input type=file>`, `files` a `fixture()`, a path relative to the script, or a list (`setInputFiles` underneath) |
| `download(name, async (page) => …)` | clicks something that makes the browser download a file, waits for it and saves it as `artifacts/<flow>/<name>`; returns that path |
| `artifact(name, url)` | fetches a file the app produced (export, CSV) with the browser's cookies into `artifacts/<flow>/<name>`; returns the path, or undefined when the request failed (recorded; the step goes on) |
| `api.get / post / put / patch / delete / json(path)` | HTTP calls on the browser context (`context.request`), sharing its cookies; responses are `{ status, ok, url, headers, body, json() }` |

Playwright notes: Chromium only. The script runs under QAGaze's harness, not Playwright's test
runner: no `test()`, fixtures or config file; the whole Playwright page and locator API works.
A flow that failed (a soft failure included) keeps its trace in the run dir, `traces/<flow>.zip`:
`npx playwright show-trace <run>/traces/<flow>.zip` shows every action with the DOM, network and
console at that moment, grouped by step. Password and key-like inputs (and `[data-qa-mask]`, plus
`qa.config.json` `maskSelectors`) are blacked out before every screenshot.

## D. Running QA ("run QA", "start QA" once set up, "QA this branch")

Run the built scripts and report, to the end on your own. Don't ask anything: not before the run, not
between flows or steps. **The scripts are frozen for the run:** never write, edit, stamp or rebuild a
script here, never use `--fail-fast` or a reuse switch (`--env QA_REUSE_*`: `qagaze run` refuses
it without `--only <one id>`), and never rerun a flow to get a pass. Judging adds findings; it
never changes a result.

1. `qagaze doctor`, and `qagaze plan` when the mode, URL or flow set changed since the user last saw the
   plan (show it in two or three lines before you start; don't wait for an answer unless something new
   needs one under hard rule 5). Fix setup problems yourself (section A). If something only the user can do is
   missing (a key, a manual sign-in), don't stop: the flows that need it are skipped; say so in the reply.
2. Don't build anything. `qagaze run` goes ahead with the built (`ok`) flows and skips the rest:
   `missing-script`, `unstamped`, `drift`, `no-spec` as `not built`, `stale` as `spec changed, rebuild`,
   `legacy-k6` as `k6 script, rebuild for Playwright`. Flows the user switched off and flows the mode
   doesn't allow are skipped too, each with its reason.
   Unbuilt ones are listed at the end of the run and the report (`Not built: <ids>. Say "build scripts" to build
   them.`); they don't fail the run (in CI, `--strict` makes them fail the gate). If you want to add a
   new flow they haven't seen, draft it and list it in the report for approval; don't hold the run for
   it. If the user named flows or tags ("QA checkout only"), limit the run with `--only <ids>` /
   `--tag <tag>` (`--only` with one id runs it even when unbuilt: that's for building, section C).
3. **Browser:** `qagaze run` uses `browser.headed` from `qa.config.json`. Add `--headed` only when the
   user asked to watch this run, `--headless` when they asked not to. If `doctor` warns that headed has
   no display, run with `--headless` and say so in the reply.
4. `qagaze run` (it prints `run dir: …` first, then one line per finished step). It runs every
   selected flow even when one fails. Long suites: run it in the background; `qagaze watch latest`
   shows where it is (exit 0 finished, 1 still running), and `qagaze watch latest --follow` prints
   each step until the run ends. Exit codes: `0` all scripted checks passed (skipped unbuilt flows don't
   count) · `1` a check failed, a flow was stopped, or (`--strict`) a flow isn't built · `2`
   usage/config · `3` the app didn't come up (read `app-start.log` in the run dir; fix the config if
   that's the cause and rerun, else report and stop).
5. **One run is the result.** Diagnose every failed or errored flow from its evidence (the FAILED
   screenshot, the error, the step's notes, `app.log`, the trace in `traces/<flow>.zip`, the app source), as in section C step 5, but
   don't fix anything: each failure is one of
   - **failed because of the app**: a finding, with the screenshot and error as evidence;
   - **the script's fault** (the app changed, a selector out of date, a wrong assumption): `test-bug`,
     listed as **needs rebuild** in the report, for the next "build scripts";
   - **environment** or **flaky**: say why; don't rerun to turn it green;
   - **skipped for a stated reason**: a missing key, a manual sign-in or 2FA, a paid flow not approved,
     switched off, not allowed by the mode, or not built. When **every** flow was skipped, nothing was
     tested: say so and why. `qagaze report` refuses a pass for such a run.

   `results.json` → `run.frozen` is `true` when every flow that ran used its built script and none
   changed during the run; `qagaze report` warns "scripts changed during the run" otherwise. Run QA
   again only after the user asks (e.g. after "build scripts").
6. **Leave things as you found them.** A flow that changes a setting or creates data ends with a step
   that puts it back where the flow allows (switch the language back, delete the record it made). The CLI
   stops an app it started and leaves an app that was already running alone.
7. **Judge** with `<run>/review.md` as your worksheet. First `qagaze recall <the flows that ran>`
   ("QA this branch": `qagaze recall --changed`): known bugs, decisions and notes tell you what is
   new. For **every step**:
   - open its screenshot with your image-viewing tool (and any extra snaps);
   - compare it with the step's `expect`, the flow's "What good looks like" and "Watch for";
   - also look for what nobody asked about: overlapping or clipped text, broken images, raw keys like
     `undefined`/`{{name}}`/`NaN`, error toasts, empty states that should have data, broken layout,
     wrong language, obviously wrong numbers, and anything that contradicts the app itself
     (`PRACTICES.md` section 5);
   - read its console errors and failed requests (`results.json` has full details and `text`, the
     page's visible text);
   - read its **accessibility violations** (axe-core, `checks.a11y`) and **budget breaches**
     (`budgets`: console errors, failed requests, LCP, CLS; the step where the worst value was seen).
     `review.md` lists both. Triage them like console errors: a real barrier is a finding with
     category `accessibility`, a slow or shifting page one with category `performance`; noise gets a
     line in the summary, not a finding. In `fail` mode they fail the gate like a failed check.
   - **intent review** (every passed flow): walk its step screenshots in order beside the spec steps
     (the table at the top of the flow in `review.md`) and confirm the journey is the one the spec
     describes: the right page, the right data, the choice the spec names, the result it asks for.
     Record `matches_spec` and `spec_reason` for every step. A "no" is a script bug: triage it
     `test-bug` and list the flow as **needs rebuild**; don't fix it during the run.
   If you can't view images, judge from `text` and mark the step `not-viewed`. Say so in the summary.
8. **Triage** every failed step or flow as one category: `product-bug` (the app is wrong; cite the error and
   the relevant `app.log` lines), `test-bug` (the script's assumption is wrong, or it passed without
   doing the spec's journey; say why and list the flow as **needs rebuild**), `environment` (port,
   docker, network, missing key), or `flaky` (the evidence points to timing, not the app; say why).
9. Write `<run>/judgments.json` (format below), each finding written as `PRACTICES.md` section 6 says
   (symptom and where in the title; the steps in `repro`, `expected` and `actual` in their own fields,
   screenshots in `evidence`, the error and log lines in `detail`), and run `qagaze report <run dir>` until
   it prints no errors. Then fix its warnings: every failed step needs a finding, and every step needs a verdict.
   It updates the bug ledger and prints `bug ledger: n new · n recurring · n regressed · n fixed since
   last run`: fill `## Repro` and `## Root cause` in the files of the **new** bugs ("Knowledge").
   Findings an active decision matches move to "Accepted by decisions" and don't count.
10. Write `<run>/report.md` (template below): the same content in Markdown, short enough for a PR comment.
    Then run `qagaze report <run dir>` once more: it adds the bug ledger block (with "Fixed since
    last run") and the decisions block above the `Full report:` line.
11. Reply to the user with: the verdict, the gate (`x/y` checks passed), the top 3 findings, the ledger
    line (new / recurring / regressed / fixed), flows skipped and why, the flows that need a rebuild,
    decisions you recorded since the last report, choices you made on your own that they should know
    about (one line), and the absolute path of `<run>/report.html` (and the dashboard link when it's open).
    When flows were skipped as unbuilt, end with the line `qagaze run` printed: `Not built: <ids>. Say "build scripts" to build them.` Nothing else, and
    no closing question.

Re-judge an existing run (e.g. after the user disputes a finding) by editing its `judgments.json` and
running `qagaze report <run dir>`; no need to rerun the flows.

### judgments.json

```json
{
  "judgedBy": "claude-code",
  "verdict": "fail",
  "summary": "2-4 plain sentences: what works, what's broken, what's new since the last run.",
  "steps": [
    { "flow": "checkout", "step": 1, "verdict": "ok", "note": "Product page as expected", "matches_spec": "yes", "spec_reason": "The first product on /shop is open, as spec step 1 says" },
    { "flow": "checkout", "step": 3, "verdict": "issue", "note": "Card label overlaps the input", "matches_spec": "yes", "spec_reason": "Guest checkout with the test card" },
    { "flow": "checkout", "step": 4, "verdict": "fail", "note": "Pay stays disabled" }
  ],
  "findings": [
    {
      "id": "F1",
      "severity": "blocker",
      "category": "product-bug",
      "source": "check",
      "title": "Pay button stays disabled after a valid card",
      "flow": "checkout",
      "step": 4,
      "evidence": ["screens/checkout/04-pay-FAILED.jpg"],
      "detail": "Assertion: expected Pay to be enabled after 10 s. Console: Cannot read properties of undefined (reading 'zip'). POST /api/cart/validate → 422.",
      "impact": "No guest can pay: every checkout ends here.",
      "repro": ["Add any product to the cart", "Check out as a guest with the test card", "Fill a valid card"],
      "expected": "Pay is enabled once the card is valid",
      "actual": "Pay stays disabled; POST /api/cart/validate → 422",
      "cause": "The validate call sends no zip for guest carts (src/cart/validate.ts reads address.zip).",
      "fix": "Send the billing zip for guests, or make zip optional in the validator.",
      "confidence": "high"
    }
  ],
  "checklist": [
    { "area": "Checkout", "check": "Guest can pay with a valid card", "result": "fail", "finding": "F1" },
    { "area": "Checkout", "check": "A declined card shows a clear error and keeps the cart", "result": "pass" },
    { "area": "Checkout", "check": "Works at a phone viewport", "result": "not-tested", "note": "no mobile flow yet" }
  ]
}
```

- `verdict`: `pass` · `pass-with-issues` (only minor/major findings, gate green) · `fail` (any blocker,
  or the gate failed because of the product) · `inconclusive` (the gate failed only because of test bugs,
  environment or flakiness).
- step `verdict`: `ok` · `issue` (works, but something's wrong on screen) · `fail` · `not-viewed`.
- step `matches_spec`: `"yes"` · `"no"`, with `spec_reason`: one line on what the screenshot shows against
  the spec step. Required for every step of a passed flow. `qagaze report` refuses `pass` /
  `pass-with-issues` when any step is `"no"` or a passed flow's step has none.
- `severity`: `blocker` (a core journey is broken, data loss, security) · `major` (a feature is wrong or
  clearly broken visually) · `minor` (cosmetic, copy) · `info`.
- `category`: product-bug, visual, content, ux, accessibility, performance, network, console, test-bug,
  environment, flaky.
- `source` (how it was found): `check` (a scripted assertion failed) · `agent` (you saw it) · `network` ·
  `console`.
- `evidence`: paths relative to the run dir (screenshots, `app.log`, artifacts). Merge duplicates: one
  finding for "avatar 404 on every page", listing the flows in `detail`.
- **In-depth analysis** (`PRACTICES.md` section 6): every blocker and major finding gets `impact` (who it
  hurts and how), `expected` and `actual`; add `repro` (the shortest steps), `cause` (your best reading
  of the code, logs and network; say "likely") and `fix` (a concrete suggestion) whenever you can.
  `qagaze report` warns when a blocker or major lacks impact, expected or actual. Put every screenshot
  that shows it in `evidence`, the clearest first.
- `confidence`: `high` · `medium` · `low`. Use `low` when you're not sure it's a bug (it could be
  intended, or you can't tell from the evidence): the report marks it **Needs a look** so a person
  decides, instead of you guessing. Don't raise a low-confidence finding above `minor` unless the
  evidence of harm is clear.
- `checklist` (optional, recommended): what you checked, grouped by `area`, one line per `check` with
  `result` `pass` · `issue` · `fail` · `not-tested`; `finding` names the finding id behind an issue or
  fail, and `note` says why something wasn't tested. Build it from the flows' "What good looks like" and
  "Watch for", the `PRACTICES.md` section 3 points you covered and the ones you didn't. It's how a reader
  sees coverage at a glance; the report shows it as "What was checked".
- Keep a finding's `title`, `flow` and `category` the same from run to run: the ledger matches a bug
  across runs by a fingerprint of them (for a failed check, of the step and its error instead of the
  title), so a reworded title shows up as a new bug.
- `priority`, `userSeverity`, `suppressed` and `decision` on a finding are written by `qagaze report`
  (from `qagaze triage` and the decision that matched it). Don't write them yourself; a finding with `suppressed` doesn't count toward the verdict.

### report.md template

```markdown
# QAGaze: <repo> <branch> @ <sha7>: <Verdict>

<summary from judgments.json>

**Gate:** x/y scripted checks passed · **Findings:** n blocker, n major, n minor · **Bugs:** n new, n recurring, n regressed, n fixed since last run

## Fix before release
1. **[Blocker] <title>** (new | recurring ×n | regressed · <flow> › step <n>, <category>, <how found>)
   - Impact: <who it hurts and how> · Expected: <…> · Actual: <…>
   - Likely cause / fix: <one line each, when known> · `<evidence path>` `knowledge/bugs/<id>.md`

## Polish and questions
- **[Minor] <title>** (<flow>, <category>): one sentence. `<evidence path>`   ← "Needs a look" when confidence is low

## What was checked
- <area>: ✓ <check> · ! <check> (F2) · ✕ <check> (F1) · – <check> (not tested: why)

## Decisions recorded
- <decision id> (<kind>): <the user's reason>   ← only those recorded since the last report

## Needs rebuild
- <flow>: <why the script, not the app, is wrong>

## Not tested / caveats
- Mode: <mode>; <flows the mode skipped, and the mode that would run them>
- <flows skipped and why, steps not viewed, flaky; risks from the coverage map no flow covers yet>

<!-- `qagaze report` puts the bug ledger block (statuses, "Fixed since last run") and the decisions
     block ("Accepted by decisions", "Decisions to review") here, above the Full report line -->

Full report: <run dir>/report.html

Not built: <ids>. Say "build scripts" to build them.   ← only when the run skipped unbuilt flows
```

## E. Crawl ("crawl", "check every page")

`qagaze crawl` visits every page it can reach from the start page (same-origin links, breadth-first,
signed out), one step per page with a screenshot and the usual evidence, plus the accessibility checks
and budgets. No scripts needed. Run it once at setup (section 0), and later only when the user asks.

1. `qagaze crawl` (`--start /docs`, `--depth`, `--max-pages`, `--include` / `--exclude <regex>` when
   the user scoped it; `qa.config.json` `crawl` holds the defaults). It never logs in. `--exclude`
   replaces the default logout/delete exclude, so keep those in yours. Exit codes as for `run`.
   A page that still looks unfinished (a spinner, an empty main area, "Loading…") gets up to 5 s more
   (`crawl.settleMs`), so late content and layout shifts are caught.
2. The gate fails on a broken link (a page that answers >= 400 or doesn't load) and on an uncaught page
   error. Console errors and failed sub-requests are listed, not gated.
3. Judge it like a run (section D, steps 7-11) with `review.md`: every page is a step; a spec-less crawl
   needs no `matches_spec`. `results.json` → `crawl` lists the pages, broken links (with the page that
   links to them), external links and skipped ones. A page marked `unsettled` never finished loading in
   that time: look at its screenshot; an endless spinner is a finding.

## F. No app to test yet

The app can't run here (section A1) and no one has given you a URL. Don't keep trying to start it, and
don't stop at "it can't run": a QA engineer asks for an environment and prepares meanwhile.

1. **Ask once, in the opening message** (section 0) or the reply to "run QA" / "QA this branch": say in
   one line why it can't run here (by name: "`.env` isn't in this checkout", "it needs Postgres and S3"),
   the command they usually run if the repo documents one, and ask them to start it and send the URL it's
   on: their own `localhost`, a preview or a staging URL. Never production. A staging URL others use is
   the shared-environment case of hard rule 5: say so, and propose mode `read-only` for it until they
   say flows may create data there.
2. **Meanwhile, do the app-free work** (`PRACTICES.md` section 10): the coverage map in
   `knowledge/app.md`, the drafted flows, a change risk review for a branch, the repo's own fast checks
   when they need no services or secrets.
3. **Report it as not run.** Write no `judgments.json` and no run: reply with what you prepared, the
   flows you'll run, and the ask. The verdict is "not tested", never pass.
4. **When the URL arrives:** `qagaze doctor --url <url>` until ready, then carry on where you were
   (`crawl --url`, build, `run --url`) without asking again. Pass `--url` to every command in this
   session; save it as `app.baseUrl` only when the user says it's the place QA should always run. If the
   URL stops answering mid-way, report the flows that ran and ask again; don't guess another URL.
