import { flow, step, env } from "../../../runtime/qa.mjs";

const bands = (n) => `<body style="margin:0">${Array.from({ length: n }, (_, i) => `<div style="height:400px;background:hsl(${i * 60} 80% 70%)">Band ${i + 1}</div>`).join("")}</body>`;

export default flow("Tall pages", async ({ page }) => {
  await step("a tall page in full", async () => {
    await page.goto(env.url("/"));
    await page.setContent(bands(9)); // 3600 px: four screens
    await page.evaluate(() => scrollTo(0, 500));
  }, { screenshot: "full" });
  await step("two screens in full", async () => {
    const y = await page.evaluate(() => scrollY);
    if (y !== 500) throw new Error(`the screenshots scrolled the page to ${y}`);
    await page.setContent(bands(4));
  }, { screenshot: "full" });
  await step("the usual screenshot", async () => page.setContent(bands(9)));
  // The window has nothing to scroll here: the main area does, and it's where the flow left it afterwards.
  const shell = (more = "") => `<body style="margin:0"><div style="display:flex;height:100vh"><nav style="width:200px;overflow:auto">${"<p>menu</p>".repeat(60)}</nav>
    <main style="flex:1;overflow:auto">${bands(9)}</main></div>${more}`;
  await step("scrolls inside", async () => {
    await page.setContent(shell());
    await page.evaluate(() => document.querySelector("main").scrollTo(0, 500));
  }, { screenshot: "full" });
  await step("under a dialog", async () => {
    const y = await page.evaluate(() => document.querySelector("main").scrollTop);
    if (y !== 500) throw new Error(`the screenshots left the main area at ${y}`);
    await page.setContent(shell(`<div role="dialog" style="position:fixed;inset:0;background:#fff">Sure?</div>`));
  }, { screenshot: "full" });
  // The main area is in a web component's shadow DOM, its content outside it (Ionic's ion-content is like that).
  await step("scrolls inside a web component", async () => {
    await page.setContent(`<app-shell>${bands(9)}</app-shell>`);
    await page.evaluate(() => {
      const root = document.querySelector("app-shell").attachShadow({ mode: "open" });
      root.innerHTML = `<main style="height:100vh;overflow:auto"><slot></slot></main>`;
      root.querySelector("main").scrollTo(0, 500);
    });
  }, { screenshot: "full" });
});
