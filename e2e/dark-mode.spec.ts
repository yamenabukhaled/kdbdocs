import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// Dark mode: the toggle switches and persists, and a sorted Home (question
// card, Coming up, collections) passes automated WCAG checks in both themes.
// Model doubles only.
test("dark mode toggles, persists and passes contrast checks", async ({
  page,
}, testInfo) => {
  test.skip(
    !!process.env.LIBRARY_TEST_PRODUCTION,
    "Uses localhost debug App Check attestation.",
  );
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await page.addInitScript(() => {
    const iso = (offset: number) => {
      const d = new Date();
      d.setDate(d.getDate() + offset);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    (window as any).LanguageModel = {
      availability: async () => "available",
      create: async () => ({
        destroy() {},
        prompt: async (messages: any[]) => {
          const prompt = messages
            .flatMap((m) => m.content.map((c: any) => c.value))
            .join("");
          const data = JSON.parse(prompt.split("\nDATA=")[1]);
          return JSON.stringify({
            summary: `Summary of ${data.name}.`,
            topics: ["notes"],
            sensitive: false,
            sensitiveReason: "",
            dates:
              data.name === "lab.md"
                ? [{ what: "Lab report due", date: iso(2) }]
                : [],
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
      const survey = sent.files.find((f: any) => f.name === "survey.md");
      const plan = {
        newCollections: [
          { key: "n1", name: "Coursework", description: "Courses." },
          { key: "n2", name: "Reference", description: "Background." },
        ],
        placements: sent.files.map((f: any) => ({
          file: f.ref,
          collection: f.name === "survey.md" ? "n2" : "n1",
          confidence: "high",
        })),
        questions: survey
          ? [
              {
                question: "Is survey.md for coursework or general reference?",
                files: [survey.ref],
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
  const scan = async (state: string) => {
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      results.violations.map((v) => `${state}: ${v.id} (${v.nodes.length})`),
    ).toEqual([]);
  };

  await page.goto("/");
  await expect(page.locator("#workspace-message")).toContainText("ready");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.locator("#library-files").setInputFiles(
    ["lab.md", "notes.md", "survey.md"].map((name) => ({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(`content of ${name}`),
    })),
  );
  await page
    .locator("#organize-panel")
    .getByRole("button", { name: "Allow cloud sorting" })
    .click();
  await expect(page.locator("#organize-panel")).toContainText("Sorted 3 files");
  // Questions sit under the Collections heading on Home.
  await expect(
    page.locator(".collection-shelf .nav-heading + #organize-panel"),
  ).toBeVisible();
  await expect(page.locator("#organize-panel")).toContainText(
    "Is survey.md for coursework",
  );
  // The due date is two days out, which can fall in next month.
  await page.locator("#coming-up-range").selectOption("all");
  await expect(page.locator("#coming-up-list li")).toHaveCount(1);
  // A file's card wears its collection's colour.
  const referenceTone = await page
    .getByRole("button", { name: "Open collection Reference" })
    .getAttribute("data-tone");
  expect(referenceTone).toMatch(/^[0-7]$/);
  await expect(
    page.locator(".document-row", { hasText: "survey.md" }),
  ).toHaveAttribute("data-tone", referenceTone!);
  await page.screenshot({ path: testInfo.outputPath("home-light.png") });
  await scan("light home");

  const toggle = page.locator("#theme-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: testInfo.outputPath("home-dark.png") });
  await scan("dark home");

  await page.locator("#open-settings").click();
  await expect(page.locator("#settings-dialog")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("settings-dark.png") });
  await scan("dark settings");
  await page.keyboard.press("Escape");

  // The choice survives a reload and beats the system setting.
  await page.reload();
  await expect(page.locator("#workspace-message")).toContainText("ready");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.locator("#all-filter").click();
  await page.screenshot({ path: testInfo.outputPath("all-dark.png") });
  await scan("dark all documents");
});
