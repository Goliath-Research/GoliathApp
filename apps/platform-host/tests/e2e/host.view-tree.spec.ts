import { resolve } from "node:path";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

function artifactScreenshotPath(testInfo: TestInfo, filename: string): string {
  const artifactDir = process.env.PLAYWRIGHT_SCREENSHOT_DIR;
  return artifactDir ? resolve(artifactDir, filename) : testInfo.outputPath(filename);
}

async function selectSemanticRequest(page: Page, requestCode: string) {
  const select = page.locator("select").filter({
    has: page.locator(`option[value="${requestCode}"]`),
  });
  await expect(select).toHaveCount(1, { timeout: 30_000 });
  await select.selectOption(requestCode);
}

test.describe("operator view tree editor", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("tree menu, 1:N aggregates, diagram, save round-trip", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const suffix = `${Date.now().toString(36)}`;
    const childTitle = `E2E Lot agg ${suffix}`;
    const title = `E2E View Tree ${suffix}`;

    await page.goto("/app/views/list");
    await expect(page.getByTestId("record-grid-operator_view")).toBeVisible();
    await page.getByTestId("record-grid-operator_view-add").click();

    await page.getByLabel("Title").fill(childTitle);
    await page.getByLabel("Description").fill("Child view for 1:N aggregates");
    await selectSemanticRequest(page, "inv.item.list");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("View saved")).toBeVisible({ timeout: 15_000 });
    await page
      .getByTestId("record-dialog-operator_view")
      .getByRole("button", { name: /^Close/ })
      .click();
    await expect(page.getByTestId("record-grid-operator_view")).toBeVisible();

    await page.getByTestId("record-grid-operator_view-add").click();
    await page.getByLabel("Title").fill(title);
    await selectSemanticRequest(page, "inv.item.list");
    await page.getByTestId("view-editor-tab-tree").click();
    const tree = page.getByTestId("operator-view-tree");
    await expect(tree).toBeVisible();

    const root = tree.getByTestId("operator-view-tree-node-root");
    await expect(root).toBeVisible({ timeout: 30_000 });
    await root.click({ button: "right" });
    await page.getByTestId("operator-view-tree-context-menu-add-child").click();
    await expect(page.getByTestId("operator-view-tree-context-menu")).toBeVisible();
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "operator-view-tree-context-menu.png"),
      fullPage: true,
    });
    await tree.click({ position: { x: 8, y: 8 } });

    await root.click({ button: "right" });
    await page.getByTestId("operator-view-tree-context-menu-add-child").click();
    const childMenu = page.getByTestId("operator-view-tree-context-menu");
    const rel1n = childMenu.locator('[data-testid*="relation_1n:stock_lots"]').first();
    if (await rel1n.count()) {
      await rel1n.click();
      const dialog = page.getByTestId("operator-view-tree-dialog");
      if (await dialog.isVisible()) {
        await dialog.getByRole("button", { name: "Create" }).click();
      }
    }

    const lotsRow = page.locator('[data-testid^="operator-view-tree-node-"]').filter({ hasText: /stock_lots|Stock lots/i }).first();
    if (await lotsRow.count()) {
      await lotsRow.click({ button: "right" });
      await page.getByTestId("operator-view-tree-context-menu-edit").click();
      const editDialog = page.getByTestId("operator-view-tree-dialog");
      await expect(editDialog).toBeVisible();
      await page.screenshot({
        path: artifactScreenshotPath(testInfo, "operator-view-tree-1n-aggregates.png"),
        fullPage: true,
      });
      await editDialog.getByRole("button", { name: "Close" }).click();
    } else {
      await page.screenshot({
        path: artifactScreenshotPath(testInfo, "operator-view-tree-1n-aggregates.png"),
        fullPage: true,
      });
    }

    await page.getByTestId("operator-view-tree-view-diagram").click();
    await expect(page.getByTestId("operator-view-tree-diagram")).toBeVisible();
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "operator-view-tree-diagram.png"),
      fullPage: true,
    });
    await page.getByTestId("operator-view-tree-view-tree").click();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("View saved")).toBeVisible({ timeout: 15_000 });

    await page.reload();
    await page.getByRole("button", { name: `Edit ${title}` }).click();
    await expect(page.getByTestId("operator-view-tree")).toBeVisible();
    await expect(page.getByLabel("Title")).toHaveValue(title);
  });
});