// Page budgets against test/fixtures/app/server.mjs (FIXTURE_BUGS=console-error,api-500,slow-page,layout-shift
// for the planted breaches): /blog throws, /pricing's /api/plans returns 500, /help paints its content
// after ~3.5 s, /blog/hello-week inserts a banner above the article after load.
import { flow, step, expect, env } from "../../../runtime/qa.mjs";

export default flow("Budgets", async ({ page }) => {
  await step("open home", async () => {
    await page.goto(env.url("/"));
    await expect(page.getByRole("heading", { name: "Welcome to Tinyapp" })).toBeVisible();
  });
  await step("open blog", async () => {
    await page.goto(env.url("/blog"));
    await expect(page.getByRole("heading", { name: "Blog" })).toBeVisible();
  });
  await step("open pricing", async () => {
    await page.goto(env.url("/pricing"));
    await expect(page.locator("#plans li").first()).not.toHaveText("Loading plans…");
  });
  await step("open help", async () => {
    await page.goto(env.url("/help"));
    await expect(page.getByRole("heading", { name: "Help centre" })).toBeVisible();
  });
  await step("open hello-week", async () => {
    await page.goto(env.url("/blog/hello-week"));
    await expect(page.locator("#banner")).toBeVisible();
  });
});
