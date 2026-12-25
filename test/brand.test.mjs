// QAGaze brand: the logo in src/brand.mjs (report, dashboard) and in docs/brand/ stays the same, the assets exist,
// and the docs use the name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND_COLOR, BRAND_COLOR_DARK, FAVICON, ICON_SHAPE, INK_COLOR, MARK_SHAPES, MARK_SVG } from "../src/brand.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRAND = path.join(ROOT, "docs", "brand");
const read = (...p) => readFileSync(path.join(ROOT, ...p), "utf8");

/** Width and height of a PNG, from its IHDR chunk. */
function pngSize(file) {
  const b = readFileSync(file);
  assert.equal(b.subarray(1, 4).toString(), "PNG", file);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

const svgOf = (f) => readFileSync(path.join(BRAND, f), "utf8");
/** The path data of an SVG file or string. */
const paths = (text) => [...text.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);

test("brand: the mark and colours in the code are those of docs/brand", () => {
  // The favicon is qagaze-icon.svg; the header's mark takes the page's text colour and has a drop a page can colour.
  assert.deepEqual(paths(ICON_SHAPE), paths(svgOf("qagaze-icon.svg")));
  assert.ok(FAVICON.startsWith("data:image/svg+xml,") && decodeURIComponent(FAVICON).includes(ICON_SHAPE));
  assert.ok(MARK_SHAPES.every((shape) => MARK_SVG.includes(shape)));
  assert.match(MARK_SVG, /<path fill="currentColor"[^>]*><path class="drop" fill="#1363ff"/);
  // Both wordmarks are one drawing, and so are the marks, each in the colours of its background.
  const colours = (f) => [...new Set([...svgOf(f).matchAll(/fill="([^"]+)"/g)].map((m) => m[1]))];
  for (const name of ["qagaze-mark", "qagaze-wordmark"]) {
    assert.deepEqual(paths(svgOf(`${name}.svg`)), paths(svgOf(`${name}-dark.svg`)), name);
    assert.deepEqual(colours(`${name}.svg`), [INK_COLOR, BRAND_COLOR]);
    assert.deepEqual(colours(`${name}-dark.svg`), ["#f0f3f6", BRAND_COLOR_DARK]);
  }
  assert.deepEqual(colours("qagaze-mark-mono.svg"), ["currentColor"]);
  assert.deepEqual(paths(svgOf("qagaze-mark-mono.svg")), [paths(svgOf("qagaze-mark.svg")).join("")]);
  const doc = svgOf("README.md");
  for (const hex of [BRAND_COLOR, BRAND_COLOR_DARK, INK_COLOR]) assert.ok(doc.includes(hex), `brand README: ${hex}`);
  assert.ok(doc.includes("Nothing ships unseen."));
  // The files need no font, no other file and no effects.
  for (const f of readdirSync(BRAND).filter((x) => x.endsWith(".svg"))) assert.doesNotMatch(svgOf(f), /<text|font-family|@import|<image|filter|Gradient|https?:\/\/(?!www\.w3\.org)/, f);
});

test("brand: PNG sizes, and every file its README and the README name exists", () => {
  for (const f of readdirSync(path.join(BRAND, "png"))) {
    const size = Number(/-(\d+)\.png$/.exec(f)[1]);
    assert.deepEqual(pngSize(path.join(BRAND, "png", f)), f.includes("wordmark") ? [size, 226] : [size, size], f);
  }
  assert.deepEqual(pngSize(path.join(BRAND, "social-preview.png")), [1280, 640]);
  for (const [dir, file] of [[BRAND, "README.md"], [ROOT, "README.md"]]) {
    const local = [...readFileSync(path.join(dir, file), "utf8").matchAll(/(?:src|srcset)="(?!https?:)([^"]+)"/g)].map((m) => m[1]);
    assert.ok(local.length > 3);
    for (const f of local) assert.ok(existsSync(path.join(dir, f)), f);
  }
});

test("brand: the old name is gone: no qa-assist or k6 outside the changelog", () => {
  const skip = new Set(["node_modules", ".git", "CHANGELOG.md", "png"]);
  const OLD = /qa[-_]assist|\bk6\b|NOTES\.md/i;
  const hits = [];
  const walk = (dir) => {
    for (const e of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (skip.has(e.name)) continue;
      if (/qa-assist|\.k6\./i.test(e.name)) hits.push(rel);
      if (e.isDirectory()) walk(rel);
      else if (/\.(mjs|js|json|md|html|sh|svg)$|^LICENSE$/.test(e.name) || dir === "bin") {
        if (OLD.test(read(rel))) hits.push(rel);
      }
    }
  };
  for (const dir of ["bin", "src", "runtime", "templates", "skills", "docs"]) walk(dir);
  for (const f of ["LICENSE", "install.sh", "package.json", "package-lock.json"]) if (OLD.test(read(f))) hits.push(f);
  // README's "Changes" list names them per version, as the changelog does.
  if (OLD.test(read("README.md").split("\n## Changes\n")[0])) hits.push("README.md");
  assert.deepEqual(hits, []);
  assert.deepEqual(JSON.parse(read("package.json")).bin, { qagaze: "bin/qagaze.mjs" });
  assert.match(read("skills/qagaze/SKILL.md"), /^name: qagaze$/m);
  assert.match(read("README.md"), /<source media="\(prefers-color-scheme: dark\)" srcset="docs\/brand\/qagaze-wordmark-dark\.svg">/);
  assert.doesNotMatch(read("README.md") + read("docs/GUIDE.md"), /npm i(nstall)? -g qagaze/);
  assert.ok(JSON.parse(read("package.json")).keywords.includes("qagaze"));
});
