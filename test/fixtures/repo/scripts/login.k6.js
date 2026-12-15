// qa-assist flow: login spec:6c4af0f9a754
import { flow, flowOptions, step, expect, env, artifact, note, skip } from "../lib/qa.js";
export const options = flowOptions({ timeout: "2m" });
export default flow("User signs in, exports data and signs out", async ({ page }) => {
  if (!env.has("QA_USER", "QA_PASSWORD")) skip("QA_USER / QA_PASSWORD not set");
  await step("1. Open sign-in", async () => {
    await page.goto(env.url("/login"));
    await page.getByLabel("Email").fill(env.require("QA_USER"));
    await page.getByLabel("Password").fill(env.require("QA_PASSWORD"));
  }, { expect: "Sign-in form filled in, password hidden, no error" });
  await step("2. Sign in", async () => {
    await Promise.all([page.waitForURL(/\/dashboard/), page.getByRole("button", { name: "Sign in" }).click()]);
    await expect(page.getByTestId("user")).toHaveText(env.require("QA_USER"));
  }, { expect: "Dashboard shows 'Signed in as <user>' and the user's avatar" });
  await step("3. Export", async () => {
    await page.getByRole("link", { name: "Export your data" }).click();
    await expect(page).toHaveURL(/\/export/);
    await artifact("export.csv", "/api/export.csv");
    note("export link: /api/export.csv");
  }, { expect: "Export page says the data is ready with a Download CSV link" });
  await step("4. Sign out", async () => {
    await page.goto(env.url("/dashboard"));
    await Promise.all([page.waitForURL(env.url("/")), page.locator("#logout").click()]);
    await expect(page.getByRole("heading", { name: "Welcome to Tinyapp" })).toBeVisible();
  }, { expect: "Back on the home page" });
});
