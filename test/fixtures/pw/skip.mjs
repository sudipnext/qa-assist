// step({ skip }) skips one step; env.require() of a missing key skips the rest of the flow.
import { flow, step, env } from "../../../runtime/qa.mjs";

export default flow("Skips", async ({ page }) => {
  await step("open home", async () => {
    await page.goto(env.url("/"));
  });
  await step("create the costly item", async () => {
    throw new Error("must not run");
  }, { skip: "reusing deck 42" });
  await step("needs a key", async () => {
    env.require("QA_TEST_MISSING_KEY");
  });
  await step("never runs", async () => {});
});
