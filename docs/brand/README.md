# QAGaze brand

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="qagaze-wordmark-dark.svg">
    <img src="qagaze-wordmark.svg" alt="QAGaze" width="340">
  </picture>
</p>

**Nothing ships unseen.**

## Name

- Written **QAGaze**: one word, capital Q, A and G. Never "Qagaze", "QaGaze", "QA-Gaze" or "QAgaze".
- Said "Q-A gaze": the letters Q and A, then *gaze*.
- `qagaze`, all lowercase, only where a machine reads it: the command, the package, the repo, the folder `qagaze/`.

Tagline: **Nothing ships unseen.** (sentence case, with the full stop). One-line pitch: *QA for teams without a QA team.*

## The logo

The Q is an eye, and its tail is the pupil, moved to the corner it looks at. The tail's corner is square like the corner of a
screen, and the ring keeps the same distance from it all the way round, which is what makes it a Q and not a C.

The letters are drawn for the mark, with about the thickness of its ring and the same square corner in the *a*. They are outlines,
so no font is needed, and the wordmark never stands next to a second Q.

| | File | Use it for |
|---|---|---|
| <img src="png/qagaze-wordmark-1200.png" alt="" width="150"> | `qagaze-wordmark.svg`, `qagaze-wordmark-dark.svg` | the name: README, website, slides. From 24 px high. |
| <img src="png/qagaze-mark-180.png" alt="" width="56"> | `qagaze-mark.svg`, `qagaze-mark-dark.svg` | the mark alone, from 32 px. |
| <img src="png/qagaze-icon-32.png" alt="" width="32"> | `qagaze-icon.svg` | 16 to 32 px: favicons, tabs. One blue that shows on light and dark. |
| <img src="png/qagaze-avatar-512.png" alt="" width="56"> | `qagaze-avatar.svg` | profile pictures: a full square that survives a round crop. |
| | `qagaze-mark-mono.svg` | one colour only (`currentColor`): print, engraving. |

`png/` has all but the one-colour mark as pictures, and `social-preview.png` (1280 x 640) is for the repo's social preview (Settings → General).
After a change to an SVG, run `node docs/brand/render.mjs` (it needs Google Chrome).

## Colours

| Name | Hex | Use |
|---|---|---|
| Ink | `#0d1117` | the ring and the letters on light backgrounds |
| Gaze blue | `#1363ff` | the drop, the icon, badges. 4.9:1 on white |
| Paper | `#f0f3f6` | the ring and the letters on dark backgrounds |
| Gaze blue, light | `#5b93ff` | the drop on dark backgrounds. 6.4:1 on Ink |
| Gaze blue, deep | `#0f55e0` | links and buttons in the report and the dashboard, 6.2:1 on white. In dark mode they are `#a9c5ff` |

Red, amber and green belong to the verdicts of a report, so the brand doesn't use them.

## Rules

- Leave free space around the logo: a quarter of its height on every side.
- Use the light files on light backgrounds and the dark ones on dark backgrounds.
- Don't recolour, stretch, rotate or outline it, and add no shadow, glow or gradient.
- Don't retype the name in a font as a logo, and don't put the mark in front of the wordmark: its Q is the mark.
  The one exception is the header of the report and the dashboard: the small mark, then the page's title as text.

In code, `src/brand.mjs` has the icon (the favicon), a slightly heavier mark for the headers of the report and the dashboard,
and the brand colours. `test/brand.test.mjs` checks that the icon and the colours match these files.
