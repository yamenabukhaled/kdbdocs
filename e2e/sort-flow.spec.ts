import { test, expect, type Page } from "@playwright/test";

// The cloud question comes before any work, the panel is not rebuilt while
// sorting, a decline is remembered, pins put files first in their
// collection, and the KDBDocs title goes Home. Model doubles only.
async function setup(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const w = window as any;
    w.__summaries = 0;
    w.LanguageModel = {
      availability: async () => "available",
      create: async () => ({
        destroy() {},
        prompt: async (messages: any[]) => {
          const prompt = messages
            .flatMap((m) => m.content.map((c: any) => c.value))
            .join("");
          const data = JSON.parse(prompt.split("\nDATA=")[1]);
          w.__summaries++;
          // Slow enough that progress ticks happen while a card is on screen.
          await new Promise((r) => setTimeout(r, 60));
          return JSON.stringify({
            summary: `Summary of ${data.name}.`,
            topics: [],
            sensitive: false,
            sensitiveReason: "",
          });
        },
      }),
    };
  });
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith("http://127.0.0.1:5190/")) return route.continue();
    if (url.includes("exchangeDebugToken"))
      return route.fulfill({ json: { token: "t", ttl: "3600s" } });
    if (url.includes(":generateContent")) {
      const sent = JSON.parse(
        JSON.parse(route.request().postData()!).contents[0].parts[0].text.split(
          "\nDATA=",
        )[1],
      );
      const plan = {
        newCollections: [
          { key: "n1", name: "Coursework", description: "" },
          { key: "n2", name: "Reference", description: "" },
        ],
        placements: sent.files.map((f: any) => ({
          file: f.ref,
          collection: "n1",
          confidence: "high",
        })),
        questions: sent.files.some((f: any) => f.name === "a.md")
          ? [
              {
                question: "Is a.md for class?",
                files: [sent.files.find((f: any) => f.name === "a.md").ref],
                options: [
                  { label: "Coursework", collection: "n1" },
                  { label: "Reference", collection: "n2" },
                ],
              },
            ]
          : [],
      };
      return route.fulfill({
        json: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: JSON.stringify(plan) }],
              },
              finishReason: "STOP",
            },
          ],
        },
      });
    }
    return route.abort();
  });
  await page.goto("/");
  await expect(page.locator("#workspace-message")).toContainText("ready");
}
const files = (names: string[]) =>
  names.map((name) => ({
    name,
    mimeType: "text/plain",
    buffer: Buffer.from(`content of ${name}`),
  }));

test("cloud question comes first; pinned files lead their collection; title goes Home", async ({
  page,
}) => {
  test.skip(
    !!process.env.LIBRARY_TEST_PRODUCTION,
    "Uses localhost debug App Check attestation.",
  );
  await setup(page);
  await page
    .locator("#library-files")
    .setInputFiles(files(["a.md", "b.md", "c.md"]));
  const panel = page.locator("#organize-panel");
  await expect(panel).toContainText("Sort these files with cloud help?");
  // Asked before any file was read on the device.
  expect(await page.evaluate(() => (window as any).__summaries)).toBe(0);
  await panel.getByRole("button", { name: "Allow cloud sorting" }).click();
  await expect(panel).toContainText("Sorted 3 files");
  await expect(panel).toContainText("Is a.md for class?");

  // A later drop runs straight through without asking again, and the
  // panel's result row is updated in place rather than rebuilt per tick.
  await page.evaluate(() => {
    (window as any).__added = 0;
    new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes)
          if ((n as Element).classList?.contains("ask-card"))
            (window as any).__added++;
    }).observe(document.getElementById("organize-panel")!, {
      childList: true,
      subtree: true,
    });
  });
  await page.locator("#library-files").setInputFiles(files(["d.md"]));
  await expect(panel).toContainText("into Coursework");
  // The open question stayed on screen the whole run and was never rebuilt.
  await expect(panel).toContainText("Is a.md for class?");
  expect(await page.evaluate(() => (window as any).__added)).toBe(0);

  // Pin c.md inside Coursework: it moves to the top and stays there.
  await page
    .getByRole("button", { name: "Open collection Coursework", exact: true })
    .click();
  await expect(page.locator("#view-title")).toHaveText("Coursework");
  const cards = page.locator("#document-list .document-row");
  await expect(cards).toHaveCount(4);
  await expect(cards.first()).not.toContainText("c.md");
  await page
    .getByRole("button", { name: "Pin c.md to the top of Coursework" })
    .click();
  await expect(cards.first()).toContainText("c.md");
  // Focus stays on the same pin after the list reorders.
  await expect(page.getByRole("button", { name: /^Unpin c.md/ })).toBeFocused();
  await expect(
    cards.first().getByRole("button", { name: /^Unpin c\.md/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(page.locator("#workspace-message")).toContainText("ready");
  await page
    .getByRole("button", { name: "Open collection Coursework", exact: true })
    .click();
  await expect(cards.first()).toContainText("c.md");

  // Opened from All Collections, a collection has a way back there.
  await page.locator("#collections-filter").click();
  await page
    .getByRole("button", { name: "Open collection Coursework", exact: true })
    .click();
  await expect(page.locator("#view-title")).toHaveText("Coursework");
  await page.getByRole("button", { name: "Back to All Collections" }).click();
  await expect(page.locator("body")).toHaveClass(/collections-page/);

  // The KDBDocs title goes Home.
  await page.getByRole("link", { name: "KDBDocs home" }).click();
  await expect(page.locator("#view-title")).toHaveText("Recently added");
});

test("keeping everything on the device is remembered for later drops", async ({
  page,
}) => {
  test.skip(
    !!process.env.LIBRARY_TEST_PRODUCTION,
    "Uses localhost debug App Check attestation.",
  );
  await setup(page);
  await page.locator("#library-files").setInputFiles(files(["a.md"]));
  const panel = page.locator("#organize-panel");
  await panel
    .getByRole("button", { name: "Keep everything on this device" })
    .click();
  await expect(panel).toContainText("Nothing was sorted yet");
  await page.reload();
  await expect(page.locator("#workspace-message")).toContainText("ready");
  await page.locator("#library-files").setInputFiles(files(["b.md"]));
  await expect(panel).toContainText("Nothing was sorted yet");
  await expect(panel).not.toContainText("cloud help");
});
