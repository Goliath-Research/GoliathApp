import { resolve } from "node:path";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

function artifactScreenshotPath(testInfo: TestInfo, filename: string): string {
  const artifactDir = process.env.PLAYWRIGHT_SCREENSHOT_DIR;
  return artifactDir ? resolve(artifactDir, filename) : testInfo.outputPath(filename);
}

async function clickContextAddChild(page: Page) {
  const item = page.getByTestId("dashboard-tree-editor-context-menu-add-child");
  await item.scrollIntoViewIfNeeded();
  await item.click({ force: true });
}

async function openNewDashboardTreeEditor(page: Page, dashTitle: string) {
  await page.goto("/app/views/dashboards");
  await expect(page.getByTestId("record-grid-operator_dashboard")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Add dashboard" }).click();
  await expect(page.getByTestId("dashboard-tree-editor")).toBeVisible({ timeout: 15_000 });
  await page.getByLabel("Title").fill(dashTitle);
}

async function openSavedDashboardTreeEditor(page: Page, dashTitle: string) {
  await page.goto("/app/views/dashboards");
  await expect(page.getByTestId("record-grid-operator_dashboard")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: `Edit ${dashTitle}` }).click();
  await expect(page.getByRole("tab", { name: "Tree" })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("tab", { name: "Tree" }).click();
  await expect(page.getByTestId("dashboard-tree-editor")).toBeVisible({ timeout: 15_000 });
}

test.describe("dashboard tree editor", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("dashboard tree: menu, chart widget form, diagram, advanced", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const suffix = `${Date.now().toString(36)}`;
    const viewTitle = `E2E Dash chart view ${suffix}`;
    const dashTitle = `E2E Dash tree ${suffix}`;

    await page.goto("/app/views/list");
    await page.getByRole("button", { name: "Add view" }).click();
    await page.getByLabel("Title").fill(viewTitle);
    await page.getByLabel("Chart type").selectOption("bar");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("View saved")).toBeVisible({ timeout: 15_000 });

    await openNewDashboardTreeEditor(page, dashTitle);

    const tree = page.getByTestId("dashboard-tree-editor");
    const root = tree.getByTestId("dashboard-tree-editor-node-root");
    await expect(root).toBeVisible({ timeout: 15_000 });
    await root.click({ button: "right" });
    const menu = page.getByTestId("dashboard-tree-editor-context-menu");
    await expect(menu).toBeVisible();
    const addChild = menu.getByTestId("dashboard-tree-editor-context-menu-add-child");
    await expect(addChild).toBeEnabled({ timeout: 30_000 });
    await clickContextAddChild(page);
    await expect(menu.getByTestId("dashboard-tree-editor-context-menu-child-type-row")).toBeVisible({
      timeout: 15_000,
    });
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "operator-dashboard-tree-menu.png"),
      fullPage: false,
    });
    await menu.getByTestId("dashboard-tree-editor-context-menu-child-type-row").click();
    await expect(page.getByTestId("dashboard-tree-editor-dialog")).toBeVisible();
    const rowHeight = page.getByLabel("Row height");
    if (await rowHeight.count()) {
      await rowHeight.fill("2");
    }
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByTestId("dashboard-tree-editor-dialog")).toBeHidden({ timeout: 15_000 });

    const rowNode = tree.locator('[data-testid^="dashboard-tree-editor-node-row_"]').first();
    await expect(rowNode).toBeVisible({ timeout: 15_000 });
    await rowNode.scrollIntoViewIfNeeded();
    await rowNode.click({ button: "right" });
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("dashboard-tree-editor-context-menu-add-child")).toBeEnabled({ timeout: 30_000 });
    await clickContextAddChild(page);
    await expect(menu.getByTestId("dashboard-tree-editor-context-menu-child-type-chart_widget")).toBeVisible({
      timeout: 15_000,
    });
    await menu.getByTestId("dashboard-tree-editor-context-menu-child-type-chart_widget").click();
    await expect(page.getByTestId("dashboard-tree-editor-dialog")).toBeVisible();
    const picker = page.locator(".dashboard-view-picker");
    await expect(picker).toBeVisible();
    await picker.getByRole("radio", { name: viewTitle }).check();
    await page.getByLabel("Chart type").selectOption("bar");
    const fieldSelects = page.locator(".dashboard-widget-param-form select");
    if (await fieldSelects.count()) {
      const category = fieldSelects.nth(0);
      if ((await category.locator("option").count()) > 1) {
        await category.selectOption({ index: 1 });
      }
    }
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "operator-dashboard-chart-widget-form.png"),
      fullPage: true,
    });
    await page.getByRole("button", { name: "Create" }).click();

    await rowNode.scrollIntoViewIfNeeded();
    await rowNode.click({ button: "right" });
    await clickContextAddChild(page);
    await menu.getByTestId("dashboard-tree-editor-context-menu-child-type-kpi_widget").click();
    await picker.getByRole("radio", { name: viewTitle }).check();
    await page.getByRole("button", { name: "Create" }).click();

    await rowNode.scrollIntoViewIfNeeded();
    await rowNode.click({ button: "right" });
    await clickContextAddChild(page);
    await menu.getByTestId("dashboard-tree-editor-context-menu-child-type-text_widget").click();
    await page.getByLabel("Title").fill("E2E note");
    await page.getByLabel("Text").fill("Dashboard tree smoke text widget.");
    await page.getByRole("button", { name: "Create" }).click();

    await page.getByRole("button", { name: "Save dashboard layout" }).click();
    await expect(page.getByText("Dashboard saved")).toBeVisible({ timeout: 20_000 });

    await page.reload();
    await openSavedDashboardTreeEditor(page, dashTitle);
    await expect(tree.getByTestId("dashboard-tree-editor-node-root")).toBeVisible();

    await tree.getByTestId("dashboard-tree-editor-view-diagram").click();
    await expect(tree.getByTestId("dashboard-tree-editor-diagram")).toBeVisible({ timeout: 15_000 });
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "operator-dashboard-tree-diagram.png"),
      fullPage: true,
    });

    await page.getByRole("tab", { name: "Advanced" }).click();
    await expect(page.getByRole("tab", { name: "Advanced" })).toHaveAttribute("aria-selected", "true");
  });
});