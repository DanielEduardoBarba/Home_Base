import { expect, test } from "@playwright/test";
import { QA_BRANCH, QA_PASSWORD, QA_REPO } from "../markers";

const password = process.env.QA_PASSWORD || QA_PASSWORD;

test.beforeEach(async ({ page, request }) => {
  const login = await request.post("/api/login", {
    data: { password },
    headers: { origin: new URL(process.env.QA_BASE_URL || "http://127.0.0.1").origin },
  });
  expect(login.ok()).toBeTruthy();
  const body = (await login.json()) as { csrfToken?: string };
  const csrf = body.csrfToken || "";
  await page.goto("/");
  await page.evaluate(
    ([token]) => {
      document.cookie = `hb_csrf=${token}; path=/`;
    },
    [csrf],
  );
});

test("CA15 cloud agents list and detail", async ({ page }) => {
  await page.goto("/cloud-agents");
  const scene = page
    .getByTestId("cloud-agents-scene")
    .or(page.getByRole("heading", { name: /cloud agents/i }));
  await expect(scene.first()).toBeVisible();

  const list = page.getByTestId("cloud-agents-list").or(page.getByRole("region", { name: /agents/i }));
  await expect(list.first()).toBeVisible();

  const row = page.getByTestId("cloud-agents-row").or(list.getByRole("link").or(list.getByRole("button"))).first();
  if (await row.count()) await row.click();

  const detail = page
    .getByTestId("cloud-agents-detail")
    .or(page.getByRole("region", { name: /detail|run|agent/i }));
  await expect(detail.first()).toBeVisible();

  const width = page.viewportSize()?.width || 0;
  const listBox = await list.first().boundingBox();
  const detailBox = await detail.first().boundingBox();
  expect(listBox).toBeTruthy();
  expect(detailBox).toBeTruthy();
  if (!listBox || !detailBox) return;

  if (width >= 1280) {
    const overlap =
      Math.min(listBox.y + listBox.height, detailBox.y + detailBox.height) - Math.max(listBox.y, detailBox.y);
    expect(listBox.x + listBox.width).toBeLessThanOrEqual(detailBox.x + 24);
    expect(overlap).toBeGreaterThan(40);
  } else {
    const stacked = detailBox.y >= listBox.y + listBox.height - 8 || listBox.y >= detailBox.y + detailBox.height - 8;
    const replaced = listBox.width > width * 0.8 && detailBox.width > width * 0.8;
    expect(stacked || replaced).toBeTruthy();
  }
});

test("CA15 seed data is the qa repo", async () => {
  expect(QA_REPO).toContain("qa-homebase");
  expect(QA_BRANCH).toBe("qa-work");
});
