// What a step records about its page: one step per kind of page. The pages are answered here, not by the
// fixture app, so each one is next to the step that opens it.
import { flow, step, expect, env, snap, api, artifact } from "../../../runtime/qa.mjs";

const html = (body) => ({ contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="en"><title>T</title><main>${body}</main></html>` });
const FADE = "<style>@keyframes in { from { opacity: 0 } }</style>";
const pages = {
  "/t/noisy": html(`<p>noisy</p><script>
    for (let i = 0; i < 40; i++) console.warn("warning " + i);
    console.error("REAL ERROR");
    for (let i = 0; i < 32; i++) fetch("/t/analytics/" + i);
    fetch("/t/orders?page=1");
  </script>`),
  "/t/leave": html(`<p>leaving</p><script>fetch("/t/slow")</script>`),
  "/t/dialogs": html(`<button onclick="alert('Sorting is broken!')">sort</button> <button onclick="out.textContent = confirm('Delete it?')">delete</button><p id="out"></p>`),
  "/t/errors": html(`<p>errors</p><script>
    function D(m) { this.message = m; }
    D.prototype = Object.create(Error.prototype, { constructor: { value: D } });
    console.error(new D("Network Error"));
    console.error("saving failed:", new D("Timeout"));
    console.error("plain");
  </script>`),
  "/t/img1": html(`<img src="data:,">`),
  "/t/img2": html(`<img src="data:,">`),
  "/t/mask": html(`<h1>Log on</h1><p>Continue on to your account. 12 results for shoes.</p>
    <label>Password <input type="password" value="correct-horse"></label> <label><input type="checkbox"> Show password</label>
    <label>Keyword <input name="keyword" value="shoes"></label> <label>API <input name="api_key" value="sk-12345"></label> sk-12345`),
  "/t/masked": html(`<style>b { text-transform: uppercase }</style><h2>Jane Doe</h2>
    <p>Balance of <b data-qa-mask>Jane Doe</b>: <i class="private">42</i>kg</p><p>42 orders</p>
    <table><tr><td class="private">A</td><td>Any</td><td class="private">B</td></tr></table>
    <div class="private"><p>12 Main St</p><p>Springfield</p></div><p>end</p><script>document.title = "Jane Doe (42): 420 orders"</script>`),
  // Web components: text in their shadow DOM, one of them masked, a masked one inside, nested, slotted, and hidden ones.
  "/t/parts": html(`<h1>Shop</h1><x-app>slotted</x-app><x-card data-qa-mask></x-card><x-gone hidden></x-gone><script>
    const part = (name, html) => customElements.define(name, class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = html; } });
    part("x-price", "<style>b { color: red }</style><b>39 euros</b>");
    part("x-app", "<style>:host { display: contents }</style>plain <p>Card of <b class=private>Jane Doe</b>, seat <i class=private>7</i></p><slot>nothing</slot><p class=private><slot name=x></slot></p><p style='display:none'>not shown</p><label>API key <input value=sk-98765></label><x-price></x-price>");
    part("x-card", "<p>4111 1111</p>");
    part("x-gone", "<p>hidden</p>");
  </script>`),
  // Masked parts that aren't whole texts of the page: short ones, slotted ones, a component of two elements.
  "/t/slots": html(`<p>17 items of A to ALL</p><x-seat></x-seat><p>CVV <x-in>837</x-in> of <x-in>Jane <b>Roe</b></x-in>, <x-slot>Agatha Marple</x-slot></p>
    <x-in><x-price></x-price></x-in><form><input name="matches"><input name="localName"></form><x-name data-qa-mask></x-name><p>end</p><script>
    const part = (name, html) => customElements.define(name, class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = html; } });
    part("x-seat", "Seat <i class=private>7</i> row <b class=private>A</b><br>tail");
    part("x-price", "<b>39 euros</b>");
    part("x-in", "<span class=private><slot></slot></span>");
    part("x-slot", "<slot class=private style='display:inline-block'></slot>");
    part("x-name", "<span>Miss</span> <span>Christie</span>");
    document.title = "Miss Christie - Account";
  </script>`),
  "/t/many": html(`<p>start</p><div id="all"></div><script>
    customElements.define("x-row", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<p>Row <b class=private>Client " + this.id + "</b> <i class=private>" + (this.id % 90 + 10) + "</i></p>"; } });
    document.getElementById("all").innerHTML = Array.from({ length: 1000 }, (_, i) => "<x-row id=" + (i + 1000) + "></x-row>").join("");
  </script>`),
  "/t/moves": html(`${FADE}<style>@keyframes spin { to { rotate: 1turn } } .open { animation: in 1.4s }</style>
    <button onclick="box.className = 'open'">open</button> <div id="box" onanimationend="state.textContent = 'open'">menu</div>
    <i style="display:block;animation:spin 1s infinite">o</i><i style="display:block;animation:spin 60s">o</i><p id="state">opening</p>`),
  "/t/scrolls": html(`<style>html { scroll-behavior: smooth }</style><a href="#end">down</a><p id="state">scrolling</p><p id="end" style="margin-top:9000px">end</p>
    <script>addEventListener("scrollend", () => (state.textContent = "arrived"))</script>`),
  // Both leave for /t/late while the step's evidence is taken: the first during its animation, the second when axe-core starts.
  "/t/leaves": html(`${FADE}<p style="animation:in 1.9s">moving on</p><script>setTimeout(() => location = "/t/late", 300)</script>`),
  "/t/leaves-axe": html(`<p>moving on</p><script>Object.defineProperty(window, "axe", { set() {}, get: () => ({ run: () => { location = "/t/late"; return new Promise(() => {}); } }) })</script>`),
  "/t/late": html(`${FADE}<p style="animation:in 0.5s" onanimationend="this.textContent = 'landed'">landing</p>`),
};

export default flow("Evidence", async ({ page }) => {
  await page.route("**/t/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pages[pathname]) return route.fulfill(pages[pathname]);
    if (pathname === "/t/slow") return; // never answered
    if (pathname === "/t/login") return route.fulfill({ status: 401, body: "no" });
    return route.fulfill({ status: 500, body: "no" });
  });
  const open = (p) => page.goto(env.url(p));

  await step("noisy", async () => {
    await open("/t/noisy");
    await page.waitForLoadState("networkidle");
  });
  await step("leave", async () => {
    await open("/t/leave");
    await open("/t/late");
  });
  await step("dialogs", async () => {
    await open("/t/dialogs");
    await page.getByRole("button", { name: "sort" }).click();
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "delete" }).click();
    await expect(page.locator("#out")).toHaveText("true");
  });
  await step("wrong password", async () => {
    await open("/t/late");
    await page.evaluate(() => Promise.all([fetch("/t/login", { method: "POST" }), fetch("/t/broken")]));
  }, { expectStatus: 401 });
  await step("errors", async () => {
    await open("/t/errors");
  });
  await step("image 1", async () => {
    await open("/t/img1");
  });
  await step("image 2", async () => {
    await open("/t/img2");
  });
  await step("mask", async () => {
    await open("/t/mask");
  });
  await step("masked", async () => {
    await open("/t/masked");
  });
  // Between two steps: it counts in the next one, once.
  await page.evaluate(() => (console.error("between two steps"), fetch("/t/broken")));
  await page.waitForTimeout(100);
  await step("after the gap", async () => {});
  await step("moves", async () => {
    await open("/t/moves");
    await page.getByRole("button", { name: "open" }).click();
    await snap("編集中");
    await expect(page.locator("#state")).toHaveText("open", { timeout: 1 }); // snap() waited for it too
    await open("/t/moves");
    await page.getByRole("button", { name: "open" }).click();
  });
  await step("scrolls", async () => {
    await open("/t/scrolls");
    await page.getByRole("link").click();
  });
  await step("names", async () => {
    for (const label of ["確認", "मेनु", "Menü", "menu", "names"]) await snap(label);
    await artifact("報告.csv", "/healthz");
    await artifact("報告.csv", "/healthz");
    await api.delete("/t/none");
  });
  await step("leaves", async () => {
    await open("/t/leaves");
  });
  await step("leaves during axe", async () => {
    await open("/t/leaves-axe");
  });
  await step("parts", async () => {
    await open("/t/parts");
  });
  await step("slots", async () => {
    await open("/t/slots");
  });
  await step("many", async () => {
    await open("/t/many");
  });
});
