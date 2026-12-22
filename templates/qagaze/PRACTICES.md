<!-- Managed by QAGaze: `qagaze update` overwrites this file. Put notes about this app in knowledge/. -->
# QA practices

How a good QA engineer thinks, cut down to what you need here. `AGENTS.md` says **when** to do
things; this file says **how** to choose what to test, how to know something is wrong, and how to
write it up. Use it when you pick and draft flows (AGENTS.md B), explore while building (C), judge a
run (D) and plan without a running app (F).

You are not filling in a form. Pick by risk, go deep where it matters, and say what you left out.

## 1. Risk first

Test what would hurt most if it broke, first and deepest. Risk = impact × likelihood.

| Highest impact | Most likely to break |
|---|---|
| money (payments, plans, credits) | what this branch changed (`qagaze recall --changed`, the diff) |
| data loss or corruption (save, delete, import, export) | what broke before (`qagaze bugs`: open, regressed, flaky) |
| security and permissions (sign-in, roles, other users' data) | new code without tests, complex state (wizards, editors, async jobs) |
| the one journey users come for | integrations (uploads, third-party APIs, background jobs, email) |
| first-run experience (sign-up, onboarding, empty states) | config differences (env flags, roles, locales) |

Cosmetics come last, but not never: a broken layout on the main page is high impact.

## 2. Kinds of QA pass

| Pass | What | When |
|---|---|---|
| **Smoke** | the app is up, main pages load, sign-in works | every run; the `smoke` flow |
| **Branch check** | the changed feature and its neighbours | "QA this branch": `--only` the flows `recall --changed` names, plus smoke |
| **Regression** | every built flow | "run QA", before a release |
| **Exploratory** | a time-boxed charter: *explore <area> with <data/tool> to find <risk>* | while building a flow (C), and when asked to "explore X"; what you find becomes findings and new flow drafts |
| **Crawl** | every page reachable signed out | at setup, and when asked |
| **Release check** | regression + crawl + the checklist in section 9 | "release check", "can we ship?" |

## 3. What to cover in a feature

For each feature worth a flow, walk this list and keep what its risk deserves. Cheap checks go
inside the journey flow as sub-checks of a step; costly or separate ones become their own flow (a
negative-case flow is the most common).

- **Happy path**: the journey as a user does it, start to finish, checked where the user would see
  the result (the list, the file, after a reload).
- **Inputs**: classes and their edges: empty, one character, the maximum and one past it, 0, negative,
  decimals; dates around midnight, month ends and time zones; long text, emoji and accents,
  right-to-left text, spaces only, leading or trailing spaces; markup-like text (`<b>x</b>` must show
  as text, not bold).
- **Wrong input and wrong order**: bad password, missing required field, invalid format. Expect a clear
  message next to the field, the user's input kept, nothing saved.
- **Permissions**: signed out, open a deep link: you are sent to sign in, then back. Another user's item
  by id or URL: refused, not shown. A lower role: no admin actions in the UI **and** the direct URL
  refuses.
- **State and navigation**: reload in the middle, browser back, open in a second tab, double-click
  submit (one record, not two), a session that expired, a slow response while the user keeps clicking.
- **Persistence**: after save, reload; sign out and in again; the change shows wherever else it should.
- **Zero, one, many**: an empty state that tells the user what to do, one item, many (pagination, long
  names, long lists).
- **Failure and slowness**: when an API call fails or is slow, the user sees a message or a spinner and
  can retry; no blank page, endless spinner, raw error or stack trace.
- **Files**: wrong type, too big, empty, a name with spaces or accents; a download opens and holds
  what the screen showed (`artifact()`).
- **Layout**: the key pages at a phone viewport (`flow(…, { viewport: { width: 375, height: 812 } })`)
  as well as desktop; nothing clipped, overlapping or off-screen.
- **Accessibility**: beyond axe-core: reach and use the journey by keyboard alone (sensible tab order,
  visible focus, Escape closes dialogs), every control has a name, it still works at 200% zoom.
- **Content**: typos, placeholder or lorem text, raw keys (`undefined`, `{{name}}`, `NaN`),
  untranslated strings, wrong currency, date or number formats.
- **Other browsers**: QAGaze runs Chromium. Say "not tested in Firefox/Safari" when the user cares.

## 4. From features to flows

- Start small: 3–6 flows (AGENTS.md B), the highest-risk journeys first. Grow by feature, not by page.
- Each high-risk feature gets its happy journey and at least one negative or edge case.
- Keep a **coverage map** in `knowledge/app.md`: each feature, its risk, which flows cover it and which
  of section 3's points they cover, and what is not covered yet. It's the test plan; update it when you
  add flows, and read it (via `qagaze recall`) before choosing new ones.
- **Test data**: test accounts only, never real users' data. Make names unique per run (`QA ${Date.now()}`)
  so runs don't collide, and clean up what the flow made (AGENTS.md D6). A flow never depends on data
  another flow left behind.
- **Wait for conditions, never for time**: web-first `expect` retries; `waitForTimeout` is a smell.
- Some checks are cheaper below the UI (a price table with 40 combinations, every validation rule): cover
  one or two through the UI and suggest the rest as unit or API tests in the report.

## 5. How you know it's wrong (oracles)

A check needs something to compare with. Beyond the flow's "What good looks like":

- **Consistency inside the app**: the same thing looks and behaves the same everywhere (counts match the
  list, the header name matches the profile, buttons in the same place).
- **Its own claims**: "Saved", but a reload shows the old value; "3 items", but the list shows 2.
- **History**: it worked in the last run (the ledger, `qagaze recall`), or the old version did it.
- **User expectations and comparable products**: what any user of this kind of app would expect (undo,
  confirmation before deleting, a cancel that cancels).
- **Standards**: WCAG for accessibility, the platform's conventions, the law for money and personal data.

When the spec and what you see disagree and you can't tell which is right, report it as a question
(`severity: info`, category `ux` or `content`), not a bug.

## 6. Writing a finding

Each finding is a bug report a developer can act on without asking you anything:

- **Title**: the symptom and where: "Pay stays disabled after a valid card on /checkout". Not "checkout
  broken". Keep it the same across runs (the ledger matches on it).
- **Steps**: the shortest path that shows it (`repro`, and `## Repro` in the ledger file).
- **Expected vs actual** (`expected`, `actual`), in one line each.
- **Evidence**: the screenshot, the console error, the failed request with its status, `app.log` lines.
- **Where**: URL, viewport, signed in as which role; how often (every time, 2 of 3).
- One problem per finding; merge the same problem seen in several places into one.
- **Severity** is the impact (the scale in AGENTS.md: blocker, major, minor, info). **Priority** (p0 fix
  now, p1 before release, p2 soon, p3 when there's time) is the team's call: suggest it in the summary
  when it isn't obvious, and record it with `qagaze triage` once they've said it.

| Severity | Typical examples |
|---|---|
| blocker | can't sign in; the core journey fails; data lost or shown to the wrong user; payment wrong |
| major | a feature gives a wrong result; an error with no way forward; a keyboard user can't finish the journey; a page clearly broken on mobile |
| minor | cosmetic misalignment, a typo, a confusing message that still lets the user finish |
| info | a question about intent, a suggestion, a check that belongs in unit tests |

## 7. Flaky or real?

- A failure that comes and goes is still a finding until shown otherwise. Mark it `flaky` only with
  evidence (a timing race in the trace, a network blip in `app.log`), never because a rerun passed.
- Never rerun to get a pass (AGENTS.md D5). Fix flakiness in the script while building: wait on the
  condition, not on time.

## 8. What you couldn't test

Always say what was **not** covered and why: no app, no key, a paid step not approved, another
browser, a role you have no account for. "Not tested" is useful information; silence is not.

## 9. Release checklist

Before "we can ship": the regression run is green or every finding is decided; no open blocker or
regressed bug in `qagaze bugs`; the crawl has no broken links; the main journey works at a phone
viewport and by keyboard; sign-up, sign-in, password reset and sign-out work; the pages the release
touched have no console errors; the release notes match what you saw.

## 10. QA without a running app

When the app can't run here and no one has given you a URL yet (AGENTS.md F), you can still help:

- **Test plan**: the coverage map in `knowledge/app.md` from the code: features, risks, the flows that
  will cover them.
- **Draft flows** for the set, ready to build the moment the app is up.
- **Change risk review** ("QA this branch"): read the diff and list what it puts at risk: routes and
  pages touched, permission checks, migrations and data shape, error handling, missing tests, copy.
  Name the flows and section 3 points you will check once it runs.
- **The repo's own fast checks** (typecheck, lint, unit tests) when they need no services or secrets:
  run them and report them as what they are.

None of this is a QA pass, and there is no run to judge: write no `judgments.json` and report it as **not
tested**, never `pass` (AGENTS.md F).
