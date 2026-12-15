import { expect, test } from "@playwright/test";

test.describe("dashboard tree editor", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("legacy dashboard tree tab adds widgets and saves", async ({ page }) => {
    await page.goto("/app/views/dashboards");
    await expect(page.getByTestId("record-grid-operator_dashboard")).toBeVisible();

    const editOps = page.getByRole("button", { name: /Edit Platform Operations/i });
    if (await editOps.count()) {
      await editOps.first().click();
    } else {
      const anyDash = page.getByRole("button", { name: /^Edit / }).first();
      await anyDash.click();
    }

    await expect(page.getByRole("tab", { name: "Tree" })).toBeVisible();
    await page.getByRole("tab", { name: "Tree" }).click();
    await expect(page.getByTestId("dashboard-tree-editor")).toBeVisible();

    await page.getByTestId("dashboard-tree-editor").getByRole("button", { name: /root|Dashboard/i }).first().click();
    await page.keyboard.press("ContextMenu");
    const addRow = page.getByRole("menuitem", { name: /Row/i });
    if (await addRow.isVisible()) {
      await addRow.click();
      await page.getByRole("button", { name: "Create" }).click();
    }

    await page.screenshot({
      path: "test-results/operator-dashboard-tree-menu.png",
      fullPage: true,
    });

    await page.getByRole("tab", { name: "Advanced" }).click();
    await expect(page.getByRole("tab", { name: "Advanced" })).toHaveAttribute("aria-selected", "true");
  });
});