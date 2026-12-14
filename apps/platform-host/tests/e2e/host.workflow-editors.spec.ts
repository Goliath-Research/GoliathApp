import { expect, test } from "@playwright/test";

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

  test("workflow tree editor adds IF with branch menu and diagram", async ({ page }) => {
    const name = `pw_tree_${Date.now()}`;
    const created = await page.request.post("/api/portal/records/workflow_version", {
      data: { name, root_node_type: "SEQUENCE" },
    });
    expect(created.status()).toBe(200);
    const { key } = (await created.json()) as { key: string };
    await page.goto(`/app/workflows/steps?version=${key}`);
    await expect(page.getByTestId("workflow-editor-tab-tree")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("workflow-tree-editor-node-root").click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-add-child").click();
    await page.getByTestId("workflow-tree-editor-context-menu-child-type-IF").click();
    await page.getByRole("button", { name: "Create" }).click();
    const ifRow = page.locator('[data-testid^="workflow-tree-editor-node-if_"]').first();
    await expect(ifRow).toBeVisible();
    await ifRow.click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-add-child").click();
    await expect(page.getByTestId("workflow-tree-editor-context-menu")).toContainText("ELSE");
    await page.keyboard.press("Escape");
    const thenSeq = page
      .locator('[data-testid^="workflow-tree-editor-node-sequence_"]')
      .filter({ has: page.locator("xpath=ancestor::li[1]//li") })
      .first();
    await (await thenSeq.count()) > 0
      ? thenSeq
      : page.locator('[data-testid^="workflow-tree-editor-node-sequence_"]').first()
    ).click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-add-child").click();
    await page.getByTestId("workflow-tree-editor-context-menu-child-type-ACTION").click();
    await page.getByRole("button", { name: "Create" }).click();
    const actionRow = page.locator('[data-testid^="workflow-tree-editor-node-action_"]').first();
    await actionRow.click({ button: "right" });
    await page.getByTestId("workflow-tree-editor-context-menu-edit").click();
    await page.getByTestId("workflow-tree-editor-view-diagram").click();
    await expect(page.getByTestId("workflow-tree-editor-diagram")).toBeVisible();
    await page.getByTestId("workflow-tree-save").click();
    await expect(page.getByRole("status")).toContainText(/Saved/i);
  });

  test("runs page shows the run inspector", async ({ page }) => {
    await page.goto("/app/workflows/runs");
    await expect(page.getByTestId("run-inspector")).toBeVisible();
    await expect(page.getByLabel("Run to inspect")).toBeVisible();
  });
});
