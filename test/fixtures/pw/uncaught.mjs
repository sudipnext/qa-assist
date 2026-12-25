// An error nobody waits for: in a listener of the script's own, while a step goes on.
import { flow, step, env } from "../../../runtime/qa.mjs";

export default flow("Uncaught", async ({ page }) => {
  page.on("dialog", async (d) => { await d.accept(); await d.accept(); });
  await step("ask", async () => {
    await page.goto(env.url("/about"));
    await page.evaluate(() => window.confirm("Sure?"));
    await page.waitForTimeout(5000);
  });
});
