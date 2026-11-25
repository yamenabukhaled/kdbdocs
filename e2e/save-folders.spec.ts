import { test, expect, type Page } from "@playwright/test";

// Feature 7: save collections as folders. The native folder picker can't be
// driven in a headless browser, so it is replaced by a folder inside the
// browser's private storage; the app code under test is unchanged.
async function newCollection(page: Page, name: string) {
  await page.locator("#home-filter").click();
  await page.locator("#new-category").click();
  await page.locator("#category-name").fill(name);
  await page.locator("#save-category").click();
  await expect(
    page.getByRole("button", { name: `Open collection ${name}` }),
  ).toBeVisible();
}

test("collections are copied into folders; nothing is overwritten, moved or deleted", async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as any).showDirectoryPicker = async () =>
      (await navigator.storage.getDirectory()).getDirectoryHandle("Exports", {
        create: true,
      });
  });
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
  // An existing file in the target folder must survive untouched.
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const exports = await root.getDirectoryHandle("Exports", { create: true });
    const course = await exports.getDirectoryHandle("Coursework", {
      create: true,
    });
    const w = await (
      await course.getFileHandle("notes.txt", { create: true })
    ).createWritable();
    await w.write("ALREADY HERE");
    await w.close();
  });
  await page
    .locator("#auto-organize")
    .evaluate((el: HTMLInputElement) => (el.checked = false));
  await page.locator("#library-files").setInputFiles([
    {
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("lecture notes"),
    },
    {
      name: "paper.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("a paper"),
    },
    {
      name: "loose.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("unfiled"),
    },
  ]);
  await expect(page.locator("#document-count")).toHaveText("3");
  await newCollection(page, "Coursework");
  await newCollection(page, "Research: own");
  await page.locator("#all-filter").click();
  await page
    .getByRole("combobox", { name: "Collection for notes.txt", exact: true })
    .selectOption({ label: "Coursework" });
  await page
    .getByRole("combobox", { name: "Collection for paper.md", exact: true })
    .selectOption({ label: "Research: own" });

  await page.locator("#collections-filter").click();
  await page.locator("#save-folders").click();
  await expect(page.locator("#workspace-message")).toContainText(
    'Saved 2 copies into 2 folders in "Exports". Nothing was moved or deleted.',
  );
  await expect(page.locator("#workspace-message")).toContainText(
    "1 unfiled file was left out.",
  );
  const tree = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const exports = await root.getDirectoryHandle("Exports");
    const out: Record<string, Record<string, string>> = {};
    for await (const [name, handle] of (exports as any).entries()) {
      out[name] = {};
      for await (const [file, fh] of (handle as any).entries())
        out[name][file] = await (await fh.getFile()).text();
    }
    return out;
  });
  expect(tree).toEqual({
    Coursework: {
      "notes.txt": "ALREADY HERE",
      "notes (2).txt": "lecture notes",
    },
    "Research- own": { "paper.md": "a paper" },
  });
  expect(outbound).toEqual([]);
});
