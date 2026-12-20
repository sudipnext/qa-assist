# QAGaze brand

<img src="png/qagaze-mark-180.png" alt="QAGaze mark" width="90"> &nbsp;
<img src="qagaze-wordmark.svg" alt="QAGaze wordmark" width="300">

**Nothing ships unseen.**

## Name

- Written **QAGaze**: one word, capital Q, A and G. In running prose "QA Gaze" is fine when the
  one-word form reads badly (a heading in all caps, a spoken script).
- Said "Q-A gaze": the letters Q and A, then *gaze*.
- `qagaze`, all lowercase, only where a machine reads it: the command, the npm package name, the repo
  folder (`qagaze/`), the GitHub repo (`sudipnext/qagaze`), file names.
- Never "Qagaze", "QaGaze", "QA-Gaze" or "QAgaze". The old name, qa-assist, appears only in migration
  notes.

Tagline: **Nothing ships unseen.** (sentence case, with the full stop). One-line pitch: *QA for teams
without a QA team.*

## The mark

An eye whose pupil carries a check mark, on a rounded tile: the agent **looks** at every screen, and what
it saw is **verified**.

| | |
|---|---|
| <img src="png/qagaze-mark-512.png" width="128" alt=""> | `qagaze-mark.svg`: full colour. Use it everywhere you can. The tile carries its own background, so it works on light and dark pages alike. |
| <img src="qagaze-mark-mono.svg" width="64" alt=""> | `qagaze-mark-mono.svg`: one colour (`currentColor`; eye and check are cut out). For places that allow one ink only: favicons in monochrome UIs, embossing, a single-colour print. |

### How it was chosen

Three concepts were drawn on the same 64-unit grid and rendered at 512 px and 16 px on white and on
GitHub's dark background (`node docs/brand/render.mjs --concepts`;
[contact sheet](concepts/png/contact-sheet.png)). They are kept in [`concepts/`](concepts/).

| Concept | 512 px | 16 px | Verdict |
|---|---|---|---|
| A. Eye with a check-mark pupil (`concepts/a-eye-check-pupil.svg`) | <img src="concepts/png/a-eye-check-pupil-512.png" width="64"> | <img src="concepts/png/a-eye-check-pupil-16.png" width="16"> | Reads as "looked and verified" at large sizes, but the outline thins to a 1 px blue ring at 16 px and nearly disappears on dark backgrounds. |
| **B. Eye in a rounded square** (`concepts/b-eye-app-icon.svg`) | <img src="concepts/png/b-eye-app-icon-512.png" width="64"> | <img src="concepts/png/b-eye-app-icon-16.png" width="16"> | **Chosen.** The tile is a solid shape that holds at 16 px on any background, the white eye stays recognisable, and it doubles as an app icon and favicon. |
| C. Magnifier lens shaped like an eye (`concepts/c-eye-magnifier.svg`) | <img src="concepts/png/c-eye-magnifier-512.png" width="64"> | <img src="concepts/png/c-eye-magnifier-16.png" width="16"> | Says "inspect" well but has no room for the check, so it loses "verified"; the handle turns to noise at 16 px. |

The final mark refines B with concept A's idea: the pupil is the dark neutral instead of blue, so at
16 px it reads as a strong dot (an eye looking back at you), and from 32 px up the white check inside
it is crisp.

## Colours

| Name | Hex | Use |
|---|---|---|
| Gaze blue | `#185fa5` | The tile, "QA" in the wordmark, links and accents. The same blue as the accent in `report.html`. 6.5:1 on white. |
| Ink | `#1b2430` | The pupil, "Gaze" in the wordmark, headings on light backgrounds. |
| White | `#ffffff` | The eye and the check. |
| Gaze blue light | `#6cabea` | "QA" in the wordmark on dark backgrounds only (7.7:1 on `#0d1117`). Not for the mark. |
| Paper | `#f2f4f7` | "Gaze" in the wordmark on dark backgrounds. |

One brand colour and one dark neutral. No gradients, shadows or outlines.

## Wordmark

The mark followed by "QAGaze" with **QA** in Gaze blue and **Gaze** in Ink, so it reads "QA gaze". The
letters are Noto Sans Bold outlined to paths, so the SVG looks the same everywhere and needs no font.

- `qagaze-wordmark.svg`: on white or light backgrounds.
- `qagaze-wordmark-dark.svg`: on dark backgrounds (Gaze blue light + Paper). The README switches to it in
  GitHub's dark mode with `<picture>`.

Body text next to the brand uses the system sans stack: `system-ui, -apple-system, "Segoe UI", Roboto,
"Helvetica Neue", Arial, sans-serif`.

## Clear space and size

- Keep clear space around the mark of at least a quarter of its width (16 units of the 64-unit grid) on
  every side; around the wordmark, a quarter of its height.
- Smallest size: the mark at 16 px (it was tuned for it); the wordmark at 24 px tall. Below that, use the
  mark alone.

## Do and don't

Do:

- Use the full-colour mark on any background; it brings its own tile.
- Use the dark wordmark on dark backgrounds, the light one on light backgrounds.
- Scale proportionally, from the SVGs.

Don't:

- Recolour the mark, swap Gaze blue and Ink, or add gradients, shadows, glows or outlines.
- Stretch, rotate or crop the mark, or put it on a busy photo.
- Set "QAGaze" in another font next to the mark, or drop the colour split in the wordmark.
- Remove the tile and float the eye on its own (use `qagaze-mark-mono.svg` if you need one colour).

## Assets

| File | What |
|---|---|
| `qagaze-mark.svg` | the mark, full colour (64 x 64 viewBox) |
| `qagaze-mark-mono.svg` | the mark, one colour (`currentColor`) |
| `qagaze-wordmark.svg` | mark + "QAGaze", for light backgrounds (414 x 96) |
| `qagaze-wordmark-dark.svg` | mark + "QAGaze", for dark backgrounds |
| `png/qagaze-mark-{16,32,180,512}.png` | the mark as PNG (favicon, tab icon, Apple touch icon, avatars) |
| `png/qagaze-wordmark-1200.png`, `png/qagaze-wordmark-dark-1200.png` | the wordmarks, 1200 px wide, transparent |
| `social-preview.png` | 1280 x 640, for the GitHub repo's social preview (Settings → General) |
| `concepts/` | the three concepts and their 512 / 16 px renders |
| `render.mjs` | regenerates the PNGs: `node docs/brand/render.mjs` (assets), `--concepts` (concepts) |

In code, the mark and colours live in `src/brand.mjs` (`report.html`'s header and favicon use it);
`test/brand.test.mjs` checks it matches `qagaze-mark.svg`.
