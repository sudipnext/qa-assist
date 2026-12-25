// A page that is slow to answer and whose images never arrive: its pictures, a screen at a time, hit their time limit.
import { flow, step, env } from "../../../runtime/qa.mjs";

export default flow("Busy page", async ({ page }) => {
  await page.route("**/never.png*", () => {});
  await step("a slow page", async () => {
    await page.goto(env.url("/about"));
    await page.setContent(`<body style="margin:0">${Array.from({ length: 7 }, (_, i) => `<div style="height:100vh">Screen ${i + 1}<img loading="lazy" alt="" width="9" height="9" src="/never.png?${i}"></div>`).join("")}</body>`, { waitUntil: "commit" });
  }, { screenshot: "screens" });
  await step("the next page", async () => page.goto(env.url("/")));
});
