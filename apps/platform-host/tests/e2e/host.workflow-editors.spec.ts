import { resolve } from "node:path";

import { expect, test, type Locator, type TestInfo } from "@playwright/test";

/** Seeded by `scripts/ci/platform_host_e2e_pg_seed.py` → `seed_action_catalog.py --use-db`. */
const E2E_WORKFLOW_ACTION = "workflow.const_string";

async function selectSeededAction(dialog: Locator) {
  const actionRow = dialog.getByTestId("pi-row-action_name");
  await expect(actionRow).toBeVisible({ timeout: 30_000 });
  const actionSelect = dialog.getByTestId("pi-ref-action_name").locator("select");
  await expect(actionSelect).toBeVisible({ timeout: 30_000 });
  await expect(actionSelect.locator(`option[value="${E2E_WORKFLOW_ACTION}"]`)).toHaveCount(1, {
    timeout: 30_000,
  });
  await actionSelect.selectOption(E2E_WORKFLOW_ACTION);
}

function artifactScreenshotPath(testInfo: TestInfo, filename: string): string {
  const artifactDir = process.env.PLAYWRIGHT_SCREENSHOT_DIR;
  return artifactDir ? resolve(artifactDir, filename) : testInfo.outputPath(filename);
}

test.describe("workflow graph editor and run inspector", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("lists workflow versions and runs", async ({ page }) => {
    await page.goto("/app");
    for (const entity of ["workflow_version", "workflow_run"]) {
      const res = await page.request.get(`/api/portal/records/${entity}`);
      expect(res.status()).toBe(200);
      expect(Array.isArray(((await res.json()) as { rows: unknown[] }).rows)).toBe(true);
    }
  });

  test("workflow runs are not edited directly", async ({ page }) => {
    await page.goto("/app");
    const res = await page.request.post("/api/portal/records/workflow_run", {
      data: { key: "1", document: {} },
    });
    expect(res.status()).toBe(400);
  });

  test("unknown run actions are rejected", async ({ page }) => {
    await page.goto("/app");
    const res = await page.request.post("/api/portal/records/workflow_run/action", {
      data: { action: "delete", key: "1" },
    });
    expect(res.status()).toBe(400);
  });

  test("definitions and steps pages render the graph editor", async ({ page }) => {
    await page.goto("/app/workflows/definitions");
    await expect(page.getByTestId("workflow-graph-definitions")).toBeVisible();
    await page.goto("/app/workflows/steps");
    await expect(page.getByTestId("workflow-graph-steps")).toBeVisible();
  });

  test("workflow tree editor adds IF with branch menu and diagram", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await page.goto("/app");
    const name = `pw_tree_${Date.now()}`;
    const created = await page.request.post("/api/portal/records/workflow_version", {
      data: { document: { name } },
    });
    expect(created.status(), await created.text()).toBe(200);
    const { key } = (await created.json()) as { key: string };
    await page.goto(`/app/workflows/steps?version=${key}`);
    await expect(page.getByTestId("workflow-editor-tab-tree")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("workflow-tree-editor-node-root").click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-add-child").click();
    await page.getByTestId("workflow-tree-editor-context-menu-child-type-IF").click();
    const dialog = page.getByTestId("workflow-tree-editor-dialog");
    await expect(dialog).toBeVisible();
    const conditionRow = dialog.getByTestId("pi-row-condition_var");
    await expect(conditionRow).toBeVisible({ timeout: 30_000 });
    const createButton = dialog.getByTestId("property-inspector-submit");
    await expect(createButton).toBeDisabled();
    await expect(dialog.getByTestId("property-inspector-required-hint")).toContainText("condition_var");
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "workflow-tree-create-required-disabled.png"),
      fullPage: true,
    });
    await conditionRow.locator("input, textarea").first().fill("result");
    await conditionRow.locator("input, textarea").first().blur();
    await expect(createButton).toBeEnabled({ timeout: 15_000 });
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    const ifRow = page.locator('[data-testid^="workflow-tree-editor-node-if_"]').first();
    await expect(ifRow).toBeVisible({ timeout: 15_000 });
    await ifRow.click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-add-child").click();
    await expect(page.getByTestId("workflow-tree-editor-context-menu")).toContainText("ELSE");
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "workflow-tree-context-menu.png"),
      fullPage: true,
    });
    // Escape also closes the wide RecordDialog; dismiss the menu with an outside click instead.
    await page.getByTestId("workflow-tree-editor-node-root").click();
    const tree = page.getByTestId("workflow-tree-editor");
    await expect(tree).toBeVisible();
    const thenSeq = tree.getByTestId("workflow-tree-editor-node-sequence_1");
    await expect(thenSeq).toBeVisible({ timeout: 15_000 });
    await thenSeq.scrollIntoViewIfNeeded();
    await thenSeq.click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-add-child").click();
    await page
      .getByTestId("workflow-tree-editor-context-menu-child-type-ACTION")
      .click({ force: true });
    const actionDialog = page.getByTestId("workflow-tree-editor-dialog");
    await expect(actionDialog).toBeVisible();
    await selectSeededAction(actionDialog);
    await actionDialog.getByRole("button", { name: "Create" }).click();
    await expect(actionDialog).toBeHidden({ timeout: 15_000 });
    const actionRow = page.locator('[data-testid^="workflow-tree-editor-node-action_"]').first();
    await expect(actionRow).toContainText(E2E_WORKFLOW_ACTION);
    await actionRow.click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-edit").click();
    const editDialog = page.getByTestId("workflow-tree-editor-dialog");
    await expect(editDialog).toBeVisible();
    await editDialog.getByRole("button", { name: "Close" }).click();
    await expect(editDialog).toBeHidden();
    await page.getByTestId("workflow-tree-editor-view-diagram").click();
    await expect(page.getByTestId("workflow-tree-editor-diagram")).toBeVisible();
    await page.screenshot({
      path: artifactScreenshotPath(testInfo, "workflow-tree-diagram.png"),
      fullPage: true,
    });

    const saveResponse = page.waitForResponse(
      (res) =>
        res.url().includes("/api/portal/records/workflow_version")
        && res.request().method() === "POST"
        && res.request().postDataJSON()?.key === key,
    );
    await page.getByTestId("workflow-tree-save").click();
    const saved = await saveResponse;
    expect(saved.ok(), await saved.text()).toBeTruthy();
    const { key: savedKey } = (await saved.json()) as { key: string };
    expect(savedKey).not.toBe(key);

    await expect(page.getByText(/Saved .+ \(inactive\)/)).toBeVisible({ timeout: 120_000 });

    await page.goto(`/app/workflows/steps?version=${savedKey}`);
    await expect(page.getByTestId("workflow-editor-tab-tree")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid^="workflow-tree-editor-node-if_"]').first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.locator('[data-testid^="workflow-tree-editor-node-action_"]').first(),
    ).toContainText(E2E_WORKFLOW_ACTION);
    await expect(page.getByTestId("workflow-tree-editor-node-sequence_1")).toBeVisible();
  });

  test("runs page shows the run inspector", async ({ page }) => {
    await page.goto("/app/workflows/runs");
    await expect(page.getByTestId("run-inspector")).toBeVisible();
    await expect(page.getByLabel("Run to inspect")).toBeVisible();
  });
});