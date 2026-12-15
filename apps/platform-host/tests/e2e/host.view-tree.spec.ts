import { expect, test } from "@playwright/test";

test.describe("operator view tree editor", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("tree tab, context menu, save, diagram toggle", async ({ page }) => {
    const suffix = `${Date.now().toString(36)}`;
    const title = `E2E View Tree ${suffix}`;

    await page.goto("/app/views/list");
    await page.getByRole("button", { name: "Add view" }).click();
    await expect(page.getByTestId("view-editor-tab-tree")).toBeVisible();

    await page.getByLabel("Title").fill(title);
    await page.getByTestId("view-editor-tab-tree").click();
    await expect(page.getByTestId("operator-view-tree")).toBeVisible();

    const rootRow = page.getByTestId("operator-view-tree").locator("[data-tree-node-key='root']").first();
    await rootRow.click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();

    await page.getByTestId("operator-view-tree-view-diagram").click();
    await expect(page.locator(".react-flow")).toBeVisible();
    await page.getByTestId("operator-view-tree-view-tree").click();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("View saved")).toBeVisible({ timeout: 15_000 });

    await page.reload();
    await page.getByRole("button", { name: `Edit ${title}` }).click();
    await expect(page.getByTestId("operator-view-tree")).toBeVisible();
    await expect(page.getByLabel("Title")).toHaveValue(title);
  });
});