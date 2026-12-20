// QAGaze brand: the mark in src/brand.mjs (report.html) and docs/brand/ stay the same, the assets exist,
// and the docs use the new name (qa-assist only in the migration notes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND_COLOR, FAVICON, INK_COLOR, MARK_SHAPES, MARK_SVG } from "../src/brand.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRAND = path.join(ROOT, "docs", "brand");
const read = (...p) => readFileSync(path.join(ROOT, ...p), "utf8");

/** Width and height of a PNG, from its IHDR chunk. */
function pngSize(file) {
  const b = readFileSync(file);
  assert.equal(b.subarray(1, 4).toString(), "PNG", file);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

test("brand: report.html's mark is the docs/brand mark, in the brand colours", () => {
  const mark = readFileSync(path.join(BRAND, "qagaze-mark.svg"), "utf8");
  for (const shape of MARK_SHAPES) {
    assert.ok(mark.includes(shape), `qagaze-mark.svg: ${shape}`);
    for (const f of ["qagaze-wordmark.svg", "qagaze-wordmark-dark.svg"]) assert.ok(readFileSync(path.join(BRAND, f), "utf8").includes(shape), `${f}: ${shape}`);
    assert.ok(MARK_SVG.includes(shape));
  }
  assert.ok(FAVICON.startsWith("data:image/svg+xml,") && decodeURIComponent(FAVICON).includes(MARK_SHAPES[0]));
  const doc = readFileSync(path.join(BRAND, "README.md"), "utf8");
  for (const hex of [BRAND_COLOR, INK_COLOR]) assert.ok(doc.includes(hex), `brand README: ${hex}`);
  assert.ok(doc.includes("Nothing ships unseen."));
  // The one-colour mark follows the text colour; the wordmarks need no font (text outlined to paths).
  assert.match(readFileSync(path.join(BRAND, "qagaze-mark-mono.svg"), "utf8"), /fill="currentColor"/);
  for (const f of ["qagaze-wordmark.svg", "qagaze-wordmark-dark.svg"]) assert.doesNotMatch(readFileSync(path.join(BRAND, f), "utf8"), /<text|font-family|@import|https?:\/\/(?!www\.w3\.org)/);
});

test("brand: PNG sizes, social preview, the concepts kept", () => {
  for (const s of [16, 32, 180, 512]) assert.deepEqual(pngSize(path.join(BRAND, "png", `qagaze-mark-${s}.png`)), [s, s]);
  for (const f of ["qagaze-wordmark-1200.png", "qagaze-wordmark-dark-1200.png"]) assert.equal(pngSize(path.join(BRAND, "png", f))[0], 1200);
  assert.deepEqual(pngSize(path.join(BRAND, "social-preview.png")), [1280, 640]);
  const concepts = readdirSync(path.join(BRAND, "concepts")).filter((f) => f.endsWith(".svg"));
  assert.equal(concepts.length, 3, concepts.join(", "));
  for (const f of concepts) assert.ok(statSync(path.join(BRAND, "concepts", "png", f.replace(".svg", "-16.png"))).size > 0, f);
});

test("brand: the docs say QAGaze; qa-assist only in the migration notes", () => {
  const files = ["README.md", "docs/GUIDE.md", "docs/brand/README.md", "skills/qagaze/SKILL.md", "templates/qagaze/README.md", "templates/qagaze/flows/_template.md", "templates/qagaze/knowledge/lessons.md", "templates/qagaze/.env.qa.example"];
  for (const rel of files) {
    // Paragraphs, list items and quote blocks that name the old name must be about moving off it.
    const blocks = read(rel).split(/\n\s*\n|\n(?=\s*[-*] |\s*\d+\. |\| )/);
    for (const b of blocks.filter((b) => /qa-assist/i.test(b))) assert.match(b, /formerly qa-assist|old name|qagaze update|renamed/i, `${rel}: qa-assist outside a migration note:\n${b}`);
  }
  assert.ok(!existsSync(path.join(ROOT, "skills", "qa-assist")), "skills/qa-assist moved to skills/qagaze");
  assert.match(read("skills/qagaze/SKILL.md"), /^name: qagaze$/m);
  assert.match(read("README.md"), /<source media="\(prefers-color-scheme: dark\)" srcset="docs\/brand\/qagaze-wordmark-dark\.svg">/);
  assert.match(read("README.md"), /Formerly qa-assist[\s\S]*npx -y github:sudipnext\/qagaze update/);
  assert.doesNotMatch(read("README.md") + read("docs/GUIDE.md"), /npm i(nstall)? -g qagaze|sudipnext\/qa-assist/);
  const changelog = read("CHANGELOG.md");
  assert.match(changelog, /^## 0\.6\.0\n\n### Renamed to QAGaze$/m);
  assert.match(changelog, /alias is removed\s+in 0\.7/);
  assert.ok(JSON.parse(read("package.json")).keywords.includes("qagaze"));
});
