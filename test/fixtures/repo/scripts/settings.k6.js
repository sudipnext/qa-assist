// qa-assist flow: settings spec:2c8d44996b9d
import { flow, flowOptions, step, expect, env } from "../lib/qa.js";
export const options = flowOptions({ timeout: "1m" });
export default flow("User can open settings", async ({ page }) => {
  await step("1. Sign in", async () => {
    await page.goto(env.url("/login"));
    await page.getByLabel("Email").fill(env.require("QA_USER"));
    await page.getByLabel("Password").fill(env.require("QA_PASSWORD"));
    await Promise.all([page.waitForURL(/\/dashboard/), page.getByRole("button", { name: "Sign in" }).click()]);
  }, { expect: "Dashboard" });
  await step("2. Open settings", async () => {
    await page.goto(env.url("/settings"));
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible({ timeout: 3000 });
  }, { expect: "A Settings heading" });
});
