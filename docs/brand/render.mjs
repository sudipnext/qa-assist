#!/usr/bin/env node
// Renders the QAGaze brand SVGs to PNG with Playwright's Chromium.
//   node docs/brand/render.mjs            the final assets in docs/brand/png/ + social-preview.png
//   node docs/brand/render.mjs --concepts  the concept marks at 512 and 16 px + a contact sheet, in concepts/png/
import { readFileSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const svg = (f) => readFileSync(path.join(here, f), "utf8");
const dataUri = (s) => `data:image/svg+xml;base64,${Buffer.from(s).toString("base64")}`;

const browser = await chromium.launch();
const page = await browser.newPage();

/** Screenshot `html` at exactly width x height CSS px (device scale 1) into `out`. */
async function shot(html, width, height, out, { transparent = true } = {}) {
  await page.setViewportSize({ width, height });
  await page.setContent(`<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent}</style></head><body>${html}</body></html>`);
  await page.waitForLoadState("load");
  await page.screenshot({ path: out, omitBackground: transparent, clip: { x: 0, y: 0, width, height } });
}

/** An SVG file as an <img> filling width x height. */
const img = (file, w, h) => `<img src="${dataUri(svg(file))}" width="${w}" height="${h}" style="display:block">`;

if (process.argv.includes("--concepts")) {
  const dir = path.join(here, "concepts", "png");
  mkdirSync(dir, { recursive: true });
  const files = readdirSync(path.join(here, "concepts")).filter((f) => f.endsWith(".svg")).sort();
  for (const f of files) {
    for (const size of [512, 16]) await shot(img(`concepts/${f}`, size, size), size, size, path.join(dir, f.replace(".svg", `-${size}.png`)));
  }
  // Contact sheet: each concept at 128 px, and its real 16 px render blown up 8x, on light and dark.
  const png16 = (f) => `data:image/png;base64,${readFileSync(path.join(dir, f.replace(".svg", "-16.png"))).toString("base64")}`;
  const cell = (f, bg) => `<div style="background:${bg};padding:16px;display:flex;gap:16px;align-items:center">
    ${img(`concepts/${f}`, 128, 128)}
    <img src="${png16(f)}" width="128" height="128" style="image-rendering:pixelated">
    <img src="${png16(f)}" width="16" height="16"></div>`;
  const rows = files.map((f) => `<div style="display:flex;font:14px system-ui"><div style="width:220px;padding:16px">${f}</div>${cell(f, "#ffffff")}${cell(f, "#0d1117")}</div>`).join("");
  await page.setViewportSize({ width: 1000, height: 180 * files.length });
  await page.setContent(`<body style="margin:0">${rows}</body>`);
  await page.waitForLoadState("load");
  await page.screenshot({ path: path.join(dir, "contact-sheet.png"), fullPage: true });
  console.log(`concepts rendered to ${path.relative(process.cwd(), dir)}`);
} else {
  const dir = path.join(here, "png");
  mkdirSync(dir, { recursive: true });
  for (const size of [16, 32, 180, 512]) await shot(img("qagaze-mark.svg", size, size), size, size, path.join(dir, `qagaze-mark-${size}.png`));
  // The wordmark's viewBox is 414 x 96.
  for (const [file, out] of [["qagaze-wordmark.svg", "qagaze-wordmark-1200.png"], ["qagaze-wordmark-dark.svg", "qagaze-wordmark-dark-1200.png"]]) {
    await shot(img(file, 1200, Math.round((1200 * 96) / 414)), 1200, Math.round((1200 * 96) / 414), path.join(dir, out));
  }
  // Social preview, 1280 x 640, opaque (GitHub shows it as is).
  await shot(`<div style="width:1280px;height:640px;background:#ffffff;display:flex;flex-direction:column;justify-content:center;padding:0 112px;box-sizing:border-box;font-family:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;border-bottom:16px solid #185fa5">
      ${img("qagaze-wordmark.svg", 621, 144)}
      <div style="margin-top:44px;font-size:60px;font-weight:700;letter-spacing:-1px;color:#1b2430">Nothing ships unseen.</div>
      <div style="margin-top:20px;font-size:30px;line-height:1.4;color:#5b6573">QA for teams without a QA team: an AI agent that builds and runs Playwright flows, crawls every page and remembers every bug.</div>
    </div>`, 1280, 640, path.join(here, "social-preview.png"), { transparent: false });
  console.log(`assets rendered to ${path.relative(process.cwd(), dir)} and social-preview.png`);
}
await browser.close();
