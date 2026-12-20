// QAGaze brand: the name, the mark and its colours, kept in one place so the logo is a single edit.
// The same mark is in docs/brand/qagaze-mark.svg (see docs/brand/README.md); test/unit.test.mjs keeps them in step.

export const PRODUCT = "QAGaze";
export const TAGLINE = "QAGaze: nothing ships unseen.";
/** Gaze blue: the brand colour (also the report's accent, report.html palette, light mode). */
export const BRAND_COLOR = "#185fa5";
/** Ink: the dark neutral (the pupil, "Gaze" in the wordmark). */
export const INK_COLOR = "#1b2430";

/** The mark's shapes on a 64x64 grid: a Gaze blue tile, a white eye, an ink pupil carrying a white check. */
export const MARK_SHAPES = [
  `<rect width="64" height="64" rx="14" fill="${BRAND_COLOR}"/>`,
  `<path d="M7 32C17 15 47 15 57 32C47 49 17 49 7 32Z" fill="#fff"/>`,
  `<circle cx="32" cy="32" r="12" fill="${INK_COLOR}"/>`,
  `<path d="M26 32.5l4.2 4.2 8-8.4" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`,
];

/** The mark as an SVG string. Full colour: it carries its own tile, so it works on light and dark pages. */
export function markSvg({ size = 20, title = PRODUCT } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="${title}">${MARK_SHAPES.join("")}</svg>`;
}

/** Inline mark for report.html's header. */
export const MARK_SVG = markSvg();
/** The mark as a favicon data URI. */
export const FAVICON = `data:image/svg+xml,${encodeURIComponent(markSvg({ size: 64 }))}`;
