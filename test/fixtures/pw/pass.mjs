// Happy path against test/fixtures/app/server.mjs: login (password masked), api, artifact, download, upload.
import { flow, step, expect, env, note, snap, api, artifact, download, upload, fixture } from "../../../runtime/qa.mjs";

const hello = fixture("files/hello.txt");

export default flow("Sign in and export", async ({ page }) => {
  await step("open login", async () => {
    await page.goto(env.url("/login"));
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  }, { expect: "Email + password form" });

  await step("fill the form", async () => {
    await page.getByLabel("Email").fill(env.require("APP_USER"));
    await page.getByLabel("Password").fill(env.require("APP_PASSWORD"));
    // Echo the typed password into the page text: the runtime must mask it in the recorded text.
    await page.evaluate(() => {
      const p = document.createElement("p");
      p.id = "echo";
      p.textContent = "typed: " + document.querySelector("input[type=password]").value;
      document.querySelector("main").appendChild(p);
    });
    await snap("form filled");
  });

  await step("sign in", async () => {
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByTestId("user")).toHaveText(env.get("APP_USER"));
  }, { expect: "Dashboard with the user's email" });

  await step("export via api and artifact", async () => {
    const r = await api.get("/api/export.csv");
    expect(r.status).toBe(200);
    expect(r.body).toContain("mon,plan");
    note("export rows", { rows: r.body.trim().split("\n").length });
    const saved = await artifact("export-api.csv", "/api/export.csv?token=abc");
    expect(saved).toBe("artifacts/pass/export-api.csv");
  });

  await step("download the export", async () => {
    await page.goto("/export"); // relative: the context has baseURL set
    const saved = await download("export.csv", async (p) => {
      await p.locator("#dl").click();
    });
    expect(saved).toBe("artifacts/pass/export.csv");
  });

  await step("upload a file", async () => {
    await page.setContent(`<input type="file" id="f" multiple><p id="out"></p>
      <script>f.onchange = async () => { out.textContent = [...f.files].map((x) => x.name + ":" + x.size).join(","); }</script>`);
    await upload(page, "#f", [hello, "files/hello.txt"]);
    await expect(page.locator("#out")).toHaveText("hello.txt:13,hello.txt:13");
    await expect.poll(async () => page.locator("#out").textContent()).toContain("hello.txt");
  }, { screenshot: "full" });
});
