// The text of a step's error, for the failures people see most.
import { flow, step, expect } from "../../../runtime/qa.mjs";

export default flow("Errors", async ({ page }) => {
  await page.setContent(`<h1>Basket</h1><p class="price">$12.00</p><p class="price">$3.00</p>
    <div style="position:relative;width:99px"><button>Pay</button><span style="position:absolute;inset:0">cover</span></div>
    <p>Paid by <b style="text-transform:uppercase" data-qa-mask>Jane <i>Doe</i></b>, seat <b class="seat" data-qa-mask>7</b>, <b class="row">42</b></p>`);
  const soft = { soft: true, screenshot: false, a11y: false };
  await step("value with a message", () => expect(page.getByRole("heading"), "the page's heading").toHaveText("Checkout", { timeout: 200 }), soft);
  await step("strict mode", () => expect(page.locator(".price"), "the price").toHaveText("$12.00", { timeout: 200 }), soft);
  await step("diff", async () => expect(["a", "b"], "the list").toEqual(["a", "c"]), soft);
  await step("missing button", () => page.getByRole("button", { name: "Refund" }).click({ timeout: 200 }), soft);
  await step("covered button", () => page.getByRole("button", { name: "Pay" }).click({ timeout: 700 }), soft);
  await step("long list", async () => expect([]).toEqual(Array(25).fill("a row")), soft);
  await step("masked text", async () => {
    await expect.soft(page.locator(".seat"), "the seat").toHaveText("42", { timeout: 200 });
    await expect(page.locator("p", { hasText: "Paid" }), "the payer").toHaveText("Paid by nobody", { timeout: 200 });
  }, soft);
  await step("masked component", async () => {
    await page.evaluate(() => {
      document.body.innerHTML = "<div data-qa-mask><x-card></x-card></div>";
      document.querySelector("x-card").attachShadow({ mode: "open" }).innerHTML = "<b>4111</b> <b>2222</b>";
    });
    await expect(page.locator("div"), "the card").toHaveText("none", { timeout: 200 });
  }, soft);
  await step("field in a masked element", async () => {
    await page.evaluate(() => (document.body.innerHTML = '<div data-qa-mask><input value="Jane Doe"><input type="checkbox" value="none"></div>'));
    await expect(page.getByRole("textbox"), "the name").toHaveValue("none", { timeout: 200 });
  }, soft);
});
