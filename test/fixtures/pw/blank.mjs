// Steps that fail before a page of the app is on screen: Chrome's own empty page and its error page.
import { flow, step } from "../../../runtime/qa.mjs";

export default flow("No page", async ({ page }) => {
  await step("before any page", async () => { throw new Error("no page yet"); }, { soft: true });
  await step("nothing answers", async () => page.goto("http://127.0.0.1:1/"), { soft: true });
});
