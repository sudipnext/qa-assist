// qa-assist flow: after-settings spec:none
import { flow, flowOptions, step, expect, env } from "../lib/qa.js";
export const options = flowOptions({ timeout: "1m" });
export default flow("Continues from the settings flow", async ({ page }) => {
  await step("1. Open home", async () => {
    await page.goto(env.url("/"));
    await expect(page.getByRole("heading", { name: "Welcome to Tinyapp" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  }, { expect: "Welcome heading, a Sign in link, header with navigation" });
});
