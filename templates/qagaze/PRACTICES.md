<!-- Managed by QAGaze: `qagaze update` overwrites this file. Put notes about this app in knowledge/. -->
# QA practices

How a good QA engineer thinks. `AGENTS.md` says **how to do** things (commands, scripts, formats); this file says
what to test, how to know something is wrong, how bad it is and how to write it up. Use it when you choose and
draft flows, when you judge a run, and when there's no app yet.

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
| **Branch check** | the changed feature and its neighbours, plus smoke | "QA this branch" |
| **Regression** | every built flow | "run QA", before a release |
| **Exploratory** | a time-boxed charter: *explore <area> with <data/tool> to find <risk>* | while building a flow, and when asked to "explore X"; what you find becomes findings and new flow drafts |
| **Crawl** | every page reachable signed out | at setup, and when asked |
| **Release check** | regression + crawl + the checklist in section 9 | "release check", "can we ship?" |

## 3. What to cover in a feature

Walk this list for each feature worth a flow and keep what its risk deserves. Cheap checks go inside the journey as
sub-checks of a step; costly or separate ones become their own flow (a flow where something must be refused is the
most common). `AGENTS.md` section C has recipes for the ones marked ◆.

- **Happy path**: the journey as a user does it, checked where the user would see the result (the list, the file).
- **Every control does something**: buttons and links without any effect are common, and no automatic check sees them.
- **Inputs**: empty, one character, the maximum and one past it, 0, negative, decimals; dates around midnight, month
  ends and time zones; long text, emoji and accents, right-to-left text, spaces only; markup-like text (`<b>x</b>` must
  show as text).
- **Wrong input and wrong order**: bad password ◆, missing field, invalid format. Expect a clear message next to the
  field, the user's input kept, nothing saved.
- **Permissions**: signed out, open a deep link: you're sent to sign in, then back. A lower role ◆: no admin actions in the
  UI **and** the direct URL refuses. Another test user's item, by its id, in the page and in the API: refused. Look at
  an API answer or two for what doesn't belong there (password hashes, other people's data).
- **State and navigation**: reload in the middle, browser back, a second tab, double-click submit (one record, not two),
  an expired session, clicking on while a response is slow ◆.
- **Persistence** ◆: after a save, the change is there for a second visitor or in the API, and shows wherever else it
  should. A reload alone proves it only when the app keeps nothing in the browser (localStorage, a cache).
- **Zero, one, many**: an empty state that says what to do, one item, many (pagination, long names).
- **Failure and slowness** ◆: when an API call fails or is slow, the user sees a message or a spinner and can retry, and is
  never told that something worked when it didn't. No blank page, endless spinner, raw error or stack trace.
- **Files**: wrong type, too big, empty, a name with spaces or accents; a download opens and holds what the screen showed.
- **Phone size** ◆: the main pages and the main journey; nothing clipped, overlapping, covered or off-screen. The crawl only
  looks at desktop size.
- **Accessibility**: axe finds missing names and poor contrast. It doesn't find clickable things that aren't buttons or
  links, contrast over a picture, or a broken tab order. So also do the journey by keyboard alone (visible focus, Enter
  and Escape work) and look at 200% zoom.
- **Content**: typos, placeholder text, raw keys (`undefined`, `{{name}}`, `NaN`), untranslated strings, wrong currency,
  date or number formats; images that are missing ◆, also when the server answers 200.
- **Speed**: the LCP budget only sees page loads. For what happens inside the page, compare step times with the last run.
- **Other browsers**: QAGaze runs Chromium. Say "not tested in Firefox/Safari" when the user cares.

## 4. From features to flows

- Start small: 3–6 flows, the highest-risk journeys first. Grow by feature, not by page. A high-risk feature gets its happy
  journey and at least one case that must be refused.
- Keep the **coverage map** in `knowledge/app.md`: one line per feature with its risk, the flows that cover it and the
  points of section 3 they check, and `not yet:` with what's missing (`qagaze plan` prints those). Read it before you choose
  new flows and update it when you add one. **Only claim what a script really asserts.**
- **Test data**: test accounts only. Make names unique per run (`QA ${Date.now()}`) so that runs don't collide and
  leftovers are easy to spot, and clean up what the flow made.
- Some checks are cheaper below the UI (a price table with 40 combinations, every validation rule): cover one or two
  through the UI and suggest the rest as unit or API tests in the report.

## 5. How you know it's wrong

A check needs something to compare with. Beyond the flow's "What good looks like":

- **The app itself**: counts match the list, the header name matches the profile, the same thing looks and behaves the
  same everywhere.
- **Its own claims**: "Saved", but the old value is back; "3 items", but the list shows 2.
- **History**: it worked in the last run (`qagaze recall`).
- **What any user would expect**: a confirmation before deleting, a cancel that cancels.
- **Standards**: WCAG, the platform's conventions, the law for money and personal data.

**On every screenshot**, also look for what nobody asked about: overlapping or clipped text, broken images, raw keys, error
toasts, empty states that should have data, a half-loaded page, the wrong language, wrong numbers.

**Usually not a bug**, so check before you report it:

- an error the flow causes on purpose (a 401 for a wrong password: `expectStatus` in the script), or one your own setup
  causes (CORS because `--url` has another host name than the app allows);
- console noise from a third party or a browser extension, which the user never notices;
- a value that misses a limit by a hair (contrast 4.49 of 4.5): `info` at most;
- black boxes in screenshots and `[MASKED]` in texts: QAGaze's masks over password fields, keys and what the team hides.

When the spec and what you see disagree and you can't tell which is right, report a question (`severity: info`, category
`ux` or `content`), not a bug.

## 6. Writing a finding

A developer can act on it without asking you anything:

- **Title**: the symptom and where: "Pay stays disabled after a valid card on /checkout". Not "checkout broken".
- **Steps** (`repro`): the shortest path that shows it, with the role and window size when they matter, and how often (every
  time, 2 of 3).
- **Expected and actual**, in one line each. **Impact**: who it hurts and how.
- **Evidence**: the screenshot, the console error, the failed request with its status, `app.log` lines.
- One problem per finding, and one finding per problem, however many places show it.
- **Severity** is the impact:

| Severity | Means | Examples |
|---|---|---|
| blocker | a core journey is broken, data loss, security | can't sign in; payment wrong; data shown to the wrong user |
| major | a feature is wrong, or clearly broken to look at | a wrong result; an error with no way forward; a keyboard user can't finish; a page broken on a phone |
| minor | cosmetic, copy; the user still gets there | misalignment, a typo, a confusing message |
| info | not a bug, or you can't tell | a question about intent, a check that belongs in unit tests |

- **Priority** (p0 fix now, p1 before release, p2 soon, p3 when there's time) is the team's call. Suggest one when it isn't
  obvious; record it once they've said it.

## 7. Flaky or real?

A failure that comes and goes is a finding until shown otherwise. Call it `flaky` only with evidence (a race in the trace, a
network blip in `app.log`), never because a second run passed. Fix flakiness in the script while building: wait for the
condition, not for time.

## 8. What you couldn't test

Always say what was **not** covered and why: no app, no key, a paid step not approved, a role without an account, pages the
crawl didn't reach. "Not tested" is useful information; silence is not.

## 9. Release checklist

Before "we can ship": the regression run is green or every finding is decided; no open blocker or regressed bug in
`qagaze bugs`; the crawl has no broken or probably broken links; the main journey works at phone size and by keyboard;
sign-up, sign-in, password reset and sign-out work; the pages the release touched have no console errors; the release
notes match what you saw.

## 10. QA without a running app

- **Test plan**: the coverage map from the code: features, risks, the flows that will cover them.
- **Draft flows**, ready to build the moment the app is up.
- **Change risk review** ("QA this branch"): read the diff and list what it puts at risk: routes and pages touched,
  permission checks, migrations and data shape, error handling, missing tests, copy. Name the flows and the points of
  section 3 you'll check once it runs.
- **The repo's own fast checks** (typecheck, lint, unit tests) when they need no services or secrets. Report them as what
  they are.

None of this is a QA pass: report it as **not tested**, never as a pass.
