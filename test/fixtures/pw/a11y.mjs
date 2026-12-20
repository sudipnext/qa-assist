// Accessibility checks against test/fixtures/app/server.mjs (run with FIXTURE_BUGS=unlabelled-input,missing-alt
// for the planted violations): /about's image has no alt, /contact's phone input has no label.
import { flow, step, expect, env } from "../../../runtime/qa.mjs";

export default flow("Accessibility", async ({ page }) => {
  await step("open about", async () => {
    await page.goto(env.url("/about"));
    await expect(page.getByRole("heading", { name: "About us" })).toBeVisible();
  });
  await step("open contact", async () => {
    await page.goto(env.url("/contact"));
    await expect(page.getByRole("heading", { name: "Contact" })).toBeVisible();
  });
  // Same image as step 1: already reported in this flow, so not again.
  await step("about again", async () => {
    await page.goto(env.url("/about"));
  });
  await step("contact again, check off", async () => {
    await page.goto(env.url("/contact"));
  }, { a11y: false });
  await step("open home", async () => {
    await page.goto(env.url("/"));
  });
});
