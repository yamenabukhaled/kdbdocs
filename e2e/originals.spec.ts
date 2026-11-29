import { test, expect } from "@playwright/test";

// Feature 6: originals kept in this browser; Open and Download from the file view.
test("originals are kept on the device and can be opened, downloaded and restored by Undo", async ({
  page,
  context,
}) => {
  const outbound: string[] = [];
  await page.route("**/*", (route) => {
    if (!route.request().url().startsWith("http://127.0.0.1:5190/")) {
      outbound.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/");
  await expect(page.locator("#workspace-message")).toContainText("ready");
  await page
    .locator("#auto-organize")
    .evaluate((el: HTMLInputElement) => (el.checked = false));
  await page.locator("#library-files").setInputFiles([
    {
      name: "brief.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# Brief\nLate penalty: 10% per day."),
    },
    {
      name: "slides.pptx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      buffer: Buffer.from("not really a pptx"),
    },
  ]);
  await expect(page.locator("#document-count")).toHaveText("2");

  // Text file: Open in a new tab, and Download with its real name and bytes.
  await page.getByRole("button", { name: "Open brief.md" }).click();
  const actions = page.locator(".file-actions");
  const popup = context.waitForEvent("page");
  await actions.getByRole("button", { name: "Open", exact: true }).click();
  const tab = await popup;
  expect(tab.url()).toMatch(/^blob:/);
  await tab.close();
  const download = page.waitForEvent("download");
  await actions.getByRole("button", { name: "Download" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("brief.md");
  const { readFile } = await import("node:fs/promises");
  expect(await readFile((await file.path())!, "utf8")).toBe(
    "# Brief\nLate penalty: 10% per day.",
  );

  // Office file (even one that failed to parse): Download only.
  await page.getByRole("button", { name: "Open slides.pptx" }).click();
  await expect(
    actions.getByRole("button", { name: "Open", exact: true }),
  ).toHaveCount(0);
  await expect(actions.getByRole("button", { name: "Download" })).toBeVisible();

  // Remove, reload, Undo: the original is still there.
  await page.getByRole("button", { name: "Open brief.md" }).click();
  await page.getByRole("button", { name: "Remove from library" }).click();
  await expect(page.locator("#document-count")).toHaveText("1");
  await page.locator("#undo-workspace").click();
  await expect(page.locator("#document-count")).toHaveText("2");
  await page.reload();
  await expect(page.locator("#workspace-message")).toContainText("ready");
  await expect(page.locator("#document-count")).toHaveText("2");
  await page.getByRole("button", { name: "Open brief.md" }).click();
  await expect(actions.getByRole("button", { name: "Download" })).toBeVisible();

  // Settings reports the space used by originals.
  await page.locator("#open-settings").click();
  await page.locator("#settings-tab-library").click();
  await expect(page.locator("#storage-info")).toContainText(
    "of original files kept so you can open them",
  );
  expect(outbound).toEqual([]);
});

test("a CSV opens as a readable table, with its content shown as text only", async ({
  page,
  context,
}) => {
  await page.route("**/*", (route) =>
    route.request().url().startsWith("http://127.0.0.1:5190/")
      ? route.continue()
      : route.abort(),
  );
  await page.goto("/");
  await expect(page.locator("#workspace-message")).toContainText("ready");
  await page
    .locator("#auto-organize")
    .evaluate((el: HTMLInputElement) => (el.checked = false));
  await page.locator("#library-files").setInputFiles([
    {
      name: "results.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        'model,test MAE\n"Linear, multiple",5.38\nNaive Bayes,<b>6.1</b>\n',
      ),
    },
  ]);
  await expect(page.locator("#document-count")).toHaveText("1");
  await page.getByRole("button", { name: "Open results.csv" }).click();
  const popup = context.waitForEvent("page");
  await page
    .locator(".file-actions")
    .getByRole("button", { name: "Open", exact: true })
    .click();
  const table = await popup;
  await expect(table.locator("th")).toHaveText(["model", "test MAE"]);
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await expect(table.locator("tbody tr").first()).toContainText(
    "Linear, multiple",
  );
  // Markup inside the file is shown as text, not rendered.
  await expect(table.locator("tbody b")).toHaveCount(0);
  await expect(table.locator("tbody")).toContainText("<b>6.1</b>");
});
