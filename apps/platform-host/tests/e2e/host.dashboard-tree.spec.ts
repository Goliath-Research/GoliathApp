import { resolve } from "node:path";

import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

function artifactScreenshotPath(testInfo: TestInfo, filename: string): string {
  const artifactDir = process.env.PLAYWRIGHT_SCREENSHOT_DIR;
  return artifactDir ? resolve(artifactDir, filename) : testInfo.outputPath(filename);
}

/** Context menu → Add child → type (same flow as workflow tree E2E). */
async function addChildFromContextMenu(page: Page, tree: Locator, nodeKey: string, childType: string) {
  const rowLi = tree.getByTestId(`dashboard-tree-editor-node-${nodeKey}`);
  await rowLi.scrollIntoViewIfNeeded();
  await rowLi.click({ button: "right" });
  const menu = page.getByTestId("dashboard-tree-editor-context-menu");
  await expect(menu).toBeVisible({ timeout: 15_000 });
  await menu.getByTestId("dashboard-tree-editor-context-menu-add-child").click();
  await menu.getByTestId(`dashboard-tree-editor-context-menu-child-type-${childType}`).click();
}

async function openNewDashboardTreeEditor(page: Page, dashTitle: string) {
  await page.goto("/app/views/dashboards");
  await expect(page.getByTestId("record-grid-operator_dashboard")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Add dashboard" }).click();
  await expect(page.getByTestId("dashboard-tree-editor")).toBeVisible({ timeout: 15_000 });
  await page.getByLabel("Title").fill(dashTitle);
}

test.describe("dashboard tree editor", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("dashboard tree: menu, diagram, save layout", async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const dashTitle = `E2E Dash tree ${Date.now().toString(36)}`;

    await openNewDashboardTreeEditor(page, dashTitle);

    const tree = page.getByTestId("dashboard-tree-editor");
    await expect(tree.getByTestId("dashboard-tree-editor-node-root")).toBeVisible({ timeout: 15_000 });
    await addChildFromContextMenu(page, tree, "root", "row");
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "operator-dashboard-tree-menu.png"),
      fullPage: false,
    });
    await expect(page.getByTestId("dashboard-tree-editor-dialog")).toBeVisible();
    const rowHeight = page.getByLabel("Row height");
    if (await rowHeight.count()) {
      await rowHeight.fill("2");
    }
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByTestId("dashboard-tree-editor-dialog")).toBeHidden({ timeout: 15_000 });
    await expect(tree.locator('[data-testid^="dashboard-tree-editor-node-row_"]').first()).toBeVisible({
      timeout: 15_000,
    });

    await tree.getByTestId("dashboard-tree-editor-view-diagram").click();
    await expect(tree.getByTestId("dashboard-tree-editor-diagram")).toBeVisible({ timeout: 15_000 });
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "operator-dashboard-tree-diagram.png"),
      fullPage: false,
    });

    await page.getByRole("button", { name: "Save dashboard layout" }).click();
    await expect(page.getByText("Dashboard saved")).toBeVisible({ timeout: 20_000 });
  });
});