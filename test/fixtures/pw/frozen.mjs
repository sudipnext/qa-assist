// A script blocks the page. Step 1 goes on in a new page (as the crawl does), step 3 doesn't.
import { flow, step, expect, env, replacePage } from "../../../runtime/qa.mjs";

export default flow("Frozen", async ({ page }) => {
  await step("replace a blocked page", async () => {
    await page.goto(env.url("/about"));
    page.evaluate(() => { for (;;); }).catch(() => {});
    page = await replacePage();
    throw new Error("/about stopped responding");
  }, { soft: true });
  await step("go on in the new page", async (current) => {
    expect(current).toBe(page);
    await page.goto(env.url("/about"));
    await page.evaluate(() => console.error("from the new page"));
  });
  await step("freeze", async () => {
    page.evaluate(() => { for (;;); }).catch(() => {});
    expect(1, "the total").toBe(2);
  }, { soft: true });
  await step("never runs", async () => {});
});
