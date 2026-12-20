// qa-assist flow: smoke spec:8a750421d362
import { flow, step, expect, env } from "../lib/qa.mjs";
export default flow("Home page loads", async ({ page }) => {
  await step("1. Open home", async () => {
    await page.goto(env.url("/"));
    await expect(page.getByRole("heading", { name: "Welcome to Tinyapp" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  }, { expect: "Welcome heading, a Sign in link, header with navigation" });
}, { timeout: "1m" });
