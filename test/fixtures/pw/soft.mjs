// Soft failures: a `soft: true` step and an `expect.soft` both fail, and the flow carries on.
import { flow, step, expect, env } from "../../../runtime/qa.mjs";

export default flow("Soft failures", async ({ page }) => {
  await step("soft step fails", async () => {
    await page.goto(env.url("/"));
    await expect(page.getByText("Pricing")).toBeVisible({ timeout: 300 });
  }, { soft: true });
  await step("soft expect fails", async () => {
    await expect.soft(page.getByRole("heading")).toHaveText("Wrong heading", { timeout: 300 });
    expect.soft(1 + 1).toBe(3);
    await expect(page.getByRole("heading")).toHaveText("Welcome to Tinyapp");
  });
  await step("still runs", async () => {
    await expect(page).toHaveTitle(/Home/);
  });
});
