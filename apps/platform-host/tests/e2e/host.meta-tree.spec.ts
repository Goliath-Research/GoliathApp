import { expect, test } from "@playwright/test";

test.describe("generic tree editor (CI postgres)", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("NavNode is a tree-shaped class and its tree loads", async ({ page }) => {
    await page.goto("/app");
    const classes = await page.request.get("/api/portal/meta-tree");
    expect(classes.status()).toBe(200);
    const body = (await classes.json()) as { classes: Array<{ className: string }> };
    expect(body.classes.map((c) => c.className)).toContain("portal/NavNode");
    const tree = await page.request.get("/api/portal/meta-tree?class=portal%2FNavNode");
    expect(tree.status()).toBe(200);
    const rows = ((await tree.json()) as { rows: unknown[] }).rows;
    expect(rows.length).toBeGreaterThan(0);
  });

  test("child-types API lists NavNode under a parent", async ({ page }) => {
    await page.goto("/app");
    const tree = await page.request.get("/api/portal/meta-tree?class=portal%2FNavNode");
    const rows = ((await tree.json()) as { rows: Array<{ objId: number; childCount: number }> }).rows;
    const parent = rows.find((r) => r.childCount > 0) ?? rows[0];
    const types = await page.request.get(
      `/api/portal/meta-tree/child-types?class=portal%2FNavNode&parentObjId=${parent!.objId}`,
    );
    expect(types.status()).toBe(200);
    const body = (await types.json()) as { types: Array<{ className: string }> };
    expect(body.types.map((t) => t.className)).toContain("portal/NavNode");
  });

  test("trees page lists tree classes; navigation page renders the tree", async ({ page }) => {
    await page.goto("/app/meta/trees");
    await expect(page.getByRole("link", { name: "portal/NavNode" })).toBeVisible();
    await page.goto("/app/admin/navigation");
    await expect(page.getByTestId("meta-tree")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("tree").first()).toBeVisible();
  });

  test("context menu, child create form, edit, and diagram toggle", async ({ page }) => {
    await page.goto("/app/admin/navigation");
    await expect(page.getByTestId("meta-tree")).toBeVisible({ timeout: 15_000 });
    const firstNode = page.getByTestId(/meta-tree-node-\d+/).first();
    await expect(firstNode).toBeVisible();

    await firstNode.getByTestId(/meta-tree-menu-\d+/).click();
    const menu = page.getByTestId("meta-tree-context-menu");
    await expect(menu).toBeVisible();
    await menu.getByTestId("meta-tree-context-menu-add-child").click();
    await page.getByTestId("meta-tree-context-menu-child-type-portal/NavNode").click();

    const dialog = page.getByTestId("meta-tree-dialog");
    await expect(dialog).toBeVisible();
    const caption = `E2E nav ${Date.now()}`;
    await dialog.getByLabel(/Caption/i).fill(caption);
    await dialog.getByRole("button", { name: "Create instance" }).click();
    await expect(dialog).not.toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(caption)).toBeVisible({ timeout: 15_000 });

    const createdRow = page.getByRole("treeitem").filter({ hasText: caption });
    await createdRow.getByTestId(/meta-tree-menu-\d+/).click();
    await menu.getByTestId("meta-tree-context-menu-edit").click();
    await expect(dialog).toBeVisible();
    const edited = `${caption} edited`;
    await dialog.getByLabel(/Caption/i).fill(edited);
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText(edited)).toBeVisible({ timeout: 15_000 });

    await page.getByTestId("meta-tree-view-diagram").click();
    await expect(page.getByTestId("meta-tree-diagram")).toBeVisible();
    await page.getByTestId("meta-tree-view-tree").click();
    await expect(page.getByRole("tree").first()).toBeVisible();
  });

  test("move requests are validated", async ({ page }) => {
    await page.goto("/app");
    const res = await page.request.post("/api/portal/meta-tree", { data: { action: "move", className: "" } });
    expect(res.status()).toBe(400);
  });
});