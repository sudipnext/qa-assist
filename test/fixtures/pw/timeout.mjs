// The flow's own timeout ends a step that hangs.
import { flow, step, env } from "../../../runtime/qa.mjs";

export default flow("Hangs", async ({ page }) => {
  await step("open home", async () => {
    await page.goto(env.url("/"));
  });
  await step("hang", async () => {
    await page.waitForTimeout(20_000);
  });
}, { timeout: "1500ms" });
