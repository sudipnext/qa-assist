// A single-page app that starts out empty: the step ends when its page has loaded, its content comes a moment later.
import { flow, step, env } from "../../../runtime/qa.mjs";

const app = (js) => ({ contentType: "text/html", body: `<!doctype html><title>App</title><div id="root"></div><script>${js}</script>` });
export default flow("Late app", async ({ page }) => {
  await page.route("**/late", (r) => r.fulfill(app(`setTimeout(() => { document.getElementById("root").innerHTML = "<h1>Loaded</h1>"; }, 900)`)));
  await page.route("**/empty", (r) => r.fulfill(app("")));
  await step("open the app", async () => { await page.goto(env.url("/late")); });
  await step("a page with nothing on it", async () => { await page.goto(env.url("/empty")); });
  await step("the same page", async () => {});
});
