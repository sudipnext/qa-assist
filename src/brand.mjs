// QAGaze brand: the name, the mark and its colours, kept in one place so the logo is a single edit.
// The drawings and their rules are in docs/brand/ (README.md there); test/brand.test.mjs keeps the two in step.

export const PRODUCT = "QAGaze";
export const TAGLINE = "QAGaze: nothing ships unseen.";
/** Gaze blue: the brand colour. Links and buttons use a darker step of it, so that small text stays readable. */
export const BRAND_COLOR = "#1363ff";
/** Gaze blue on dark backgrounds. */
export const BRAND_COLOR_DARK = "#5b93ff";
/** Ink: the ring and the letters on light backgrounds. */
export const INK_COLOR = "#0d1117";

/**
 * The mark for 20 to 32 px on a 64x64 grid, a little heavier than docs/brand/qagaze-mark.svg: a ring in the text's colour (an
 * eye, and the Q) and the drop in the corner (its pupil, and the Q's tail). A page's CSS can colour `.drop` for dark mode.
 */
export const MARK_SHAPES = [
  `<path fill="currentColor" d="M63.64 36.77A32 32 0 1 0 36.77 63.64A19 19 0 0 1 31.1 51.98A20 20 0 1 1 51.98 31.1A19 19 0 0 1 63.64 36.77Z"/>`,
  `<path class="drop" fill="${BRAND_COLOR}" d="M50 36A14 14 0 0 1 64 50L64 64L50 64A14 14 0 0 1 36 50A14 14 0 0 1 50 36Z"/>`,
];

/** The favicon's drawing (docs/brand/qagaze-icon.svg): one blue, so that it shows on light and dark tabs, and sharp at 16 px. */
export const ICON_SHAPE = `<path fill="${BRAND_COLOR}" d="M64 32A32 32 0 1 0 32 64L32 52A20 20 0 1 1 52 32ZM50 36A14 14 0 0 1 64 50L64 64L50 64A14 14 0 0 1 36 50A14 14 0 0 1 50 36Z"/>`;

/** The mark as an SVG string, to put into a page: its ring takes the colour of the text around it. */
export function markSvg({ size = 20, title = PRODUCT } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="${title}">${MARK_SHAPES.join("")}</svg>`;
}

/** Inline mark for report.html's header. */
export const MARK_SVG = markSvg();
/** The icon as a favicon data URI. */
export const FAVICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${ICON_SHAPE}</svg>`)}`;
