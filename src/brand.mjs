// QAGaze brand: the name, the mark and its colour, kept in one place so the logo is a single edit.

export const PRODUCT = "QAGaze";
export const TAGLINE = "QAGaze: nothing ships unseen.";
/** The report's accent blue (report.html palette, light mode). */
export const BRAND_COLOR = "#185fa5";

/** The mark: an eye with a check inside, one colour. `color` defaults to currentColor (follows the text). */
export function markSvg({ color = "currentColor", size = 20, title = PRODUCT } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="${title}"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><path d="M8.5 12.2l2.3 2.3 4.7-4.8"/></svg>`;
}

/** Inline mark for report.html, coloured by the surrounding text. */
export const MARK_SVG = markSvg();
/** The mark as a favicon data URI (fixed colour: a favicon can't use currentColor). */
export const FAVICON = `data:image/svg+xml,${encodeURIComponent(markSvg({ color: BRAND_COLOR, size: 64 }))}`;
