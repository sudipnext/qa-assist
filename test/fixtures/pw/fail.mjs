// A hard assertion fails in step 2: FAILED screenshot, flow failed, trace kept, step 3 never runs.
import { flow, step, expect, env } from "../../../runtime/qa.mjs";

export default flow("Failing assertion", async ({ page }) => {
  await step("open home", async () => {
    await page.goto(env.url("/"));
  });
  await step("expect a banner that isn't there", async () => {
    await expect(page.getByText("Welcome back, admin"), "admin banner").toBeVisible({ timeout: 500 });
  }, { expect: "Admin banner" });
  await step("never runs", async () => {});
});
