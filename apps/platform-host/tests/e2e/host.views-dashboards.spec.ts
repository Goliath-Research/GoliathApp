import { expect, test } from "@playwright/test";

test.describe("views and dashboards editors", () => {
  test.skip(
    () => process.env.PLAYWRIGHT_AUTH_E2E !== "1",
    "requires PG seed + dev login (CI frontend job)",
  );

  test("structured view editor has no JSON textarea and saves", async ({ page }) => {
    const suffix = `${Date.now().toString(36)}`;
    const title = `E2E Structured View ${suffix}`;

    await page.goto("/app/views/list");
    await expect(page.getByTestId("record-grid-operator_view")).toBeVisible();
    await page.getByRole("button", { name: "Add view" }).click();
    await expect(page.getByRole("heading", { name: "View editor" })).toBeVisible();
    await expect(page.locator("textarea")).toHaveCount(0);

    await page.getByLabel("Title").fill(title);
    await page.getByLabel("Description").fill("E2E structured editor");
    await page.getByLabel("Row limit").fill("15");
    await page.getByLabel("Chart type").selectOption("bar");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("View saved")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: `Edit ${title}` })).toBeAttached();

    await page.reload();
    await page.getByRole("button", { name: `Edit ${title}` }).click();
    await expect(page.getByLabel("Title")).toHaveValue(title);
    await expect(page.getByLabel("Row limit")).toHaveValue("15");
  });

  test("dashboard grid editor saves widgets", async ({ page }) => {
    const suffix = `${Date.now().toString(36)}`;
    const viewTitle = `E2E Dash View ${suffix}`;
    const dashTitle = `E2E Dashboard ${suffix}`;

    await page.goto("/app/views/list");
    await page.getByRole("button", { name: "Add view" }).click();
    await page.getByLabel("Title").fill(viewTitle);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("View saved")).toBeVisible({ timeout: 15_000 });

    await page.goto("/app/views/dashboards");
    await expect(page.getByTestId("record-grid-operator_dashboard")).toBeVisible();
    await page.getByRole("button", { name: "Add dashboard" }).click();
    await expect(page.locator("#dash-layout-heading")).toBeVisible();
    await expect(page.locator("textarea")).toHaveCount(0);

    await page.getByLabel("Title").fill(dashTitle);
    await page.getByRole("tab", { name: "Advanced" }).click();
    await page.getByRole("button", { name: "Save dashboard" }).click();
    await expect(page.getByText("Dashboard saved")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: `+ ${viewTitle}` }).click();

    await page.getByRole("button", { name: "Save dashboard" }).click();
    await expect(page.getByText("Dashboard saved")).toBeVisible({ timeout: 15_000 });

    await page.reload();
    await expect(page.getByTestId("record-grid-operator_dashboard")).toBeVisible({ timeout: 30_000 });
    const dashListRes = await page.request.get("/api/portal/dashboards");
    expect(dashListRes.ok()).toBeTruthy();
    const dashList = (await dashListRes.json()) as {
      dashboards?: Array<{ dashboardId: number; title?: string }>;
    };
    const dashRow = (dashList.dashboards ?? []).find((d) => d.title === dashTitle);
    expect(dashRow?.dashboardId).toBeTruthy();
    const dashId = dashRow!.dashboardId;

    await expect
      .poll(
        async () => {
          const widgetsRes = await page.request.get(`/api/portal/dashboards/${dashId}/widgets`);
          if (!widgetsRes.ok()) return 0;
          const body = (await widgetsRes.json()) as { widgets?: unknown[] };
          return body.widgets?.length ?? 0;
        },
        { timeout: 60_000, intervals: [500, 1000, 2000] },
      )
      .toBe(1);

    await page.getByRole("button", { name: `Edit ${dashTitle}` }).click();
    await page.getByRole("tab", { name: "Advanced" }).click();
    await expect(page.getByLabel("Widget title")).toHaveCount(1, { timeout: 30_000 });
  });
});
