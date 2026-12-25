#!/usr/bin/env node
// Renders the QAGaze brand SVGs to docs/brand/png/ and draws social-preview.png, with Playwright and the installed Chrome.
//   node docs/brand/render.mjs
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const uri = (file, type) => `data:${type};base64,${readFileSync(path.join(here, file)).toString("base64")}`;
const svg = (file, width, height) => `<img src="${uri(file, "image/svg+xml")}" width="${width}" height="${height}" style="display:block">`;

const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage();

/** Screenshot `html` at exactly width x height px into `out`. */
async function shot(html, width, height, out, { transparent = true } = {}) {
  await page.setViewportSize({ width, height });
  await page.setContent(`<!doctype html><style>html,body{margin:0;background:transparent}</style>${html}`);
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  await page.screenshot({ path: path.join(here, out), omitBackground: transparent });
}

mkdirSync(path.join(here, "png"), { recursive: true });
for (const [file, sizes] of [["qagaze-icon", [16, 32]], ["qagaze-mark", [180, 512]], ["qagaze-mark-dark", [180, 512]], ["qagaze-avatar", [512]]]) {
  for (const size of sizes) await shot(svg(`${file}.svg`, size, size), size, size, `png/${file}-${size}.png`);
}
// The wordmark's viewBox is 510 x 96.
for (const file of ["qagaze-wordmark", "qagaze-wordmark-dark"]) await shot(svg(`${file}.svg`, 1200, 226), 1200, 226, `png/${file}-1200.png`);

// Social preview, 1280 x 640, opaque (GitHub shows it as is): what it is on the left, one finding on the right, large enough
// to read in a chat. The finding is the first one of the report in docs/images/.
const fact = (label, value, color) => `<div style="flex:1"><div style="font-size:19px;color:#5b6472">${label}</div><div style="font-size:42px;font-weight:700;letter-spacing:-.5px;color:${color}">${value}</div></div>`;
await shot(`<div style="position:relative;width:1280px;height:640px;overflow:hidden;background:#0d1117;font-family:'Noto Sans',system-ui,-apple-system,'Segoe UI',sans-serif">
    <div style="position:absolute;left:76px;top:142px;width:560px">
      ${svg("qagaze-wordmark-dark.svg", 425, 80)}
      <div style="margin-top:44px;font-size:47px;line-height:1.15;font-weight:700;letter-spacing:-.8px;color:#f0f3f6">Nothing ships unseen.</div>
      <div style="margin-top:20px;font-size:26px;line-height:1.45;color:#a9b3c0">Say in plain language what to test in your web app. Your coding agent runs it, looks at every screenshot and reports the bugs.</div>
    </div>
    <div style="position:absolute;left:712px;top:122px;width:492px;height:396px;box-sizing:border-box;padding:30px 34px;border-radius:20px;background:#fff;color:#14181f">
      <div style="display:flex;align-items:center;gap:13px;font-size:23px">${svg("qagaze-mark.svg", 34, 34)}<span style="flex:1">demo-shop</span><span style="padding:5px 18px;border-radius:10px;background:#fcebeb;color:#a32d2d;font-weight:600">Fail</span></div>
      <div style="margin:24px 0 22px;height:1px;background:#e3e7ec"></div>
      <div style="font-size:19px;font-weight:600;color:#a32d2d">Blocker</div>
      <div style="margin-top:6px;font-size:32px;line-height:1.28;font-weight:700;letter-spacing:-.4px">The order costs more than the cart said</div>
      <div style="display:flex;margin-top:26px">${fact("Expected", "$75.20", "#14181f")}${fact("Actual", "$83.00", "#a32d2d")}</div>
    </div>
  </div>`, 1280, 640, "social-preview.png", { transparent: false });
await browser.close();
console.log("rendered docs/brand/png/ and docs/brand/social-preview.png");
