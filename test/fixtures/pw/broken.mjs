// Not a valid module: the harness reports a failed flow and still exits 0.
import { flow } from "../../../runtime/qa.mjs";
export default flow("Broken", async ({ page }) => {
  await page.goto(
});
