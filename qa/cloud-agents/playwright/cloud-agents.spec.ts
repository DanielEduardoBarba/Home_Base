import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const html = readFileSync(process.env.QA_SCENE_HTML || "/tmp/qa-cloud-agents-scene.html", "utf8");

test.beforeEach(async ({ page }) => {
  await page.setContent(html, { waitUntil: "domcontentloaded" });
});

test("CA15 list and detail", async ({ page }) => {
  const width = page.viewportSize()?.width || 0;
  const list = page.getByTestId("ca-list");
  const detail = page.getByTestId("ca-detail");
  const log = page.getByTestId("ca-log");
  await expect(page.getByTestId("ca-archived")).toHaveText("Archived");

  if (width >= 1280) {
    await expect(list).toBeVisible();
    await expect(detail).toBeVisible();
    await expect(log).toBeVisible();
    const listBox = await list.boundingBox();
    const detailBox = await detail.boundingBox();
    expect(listBox).toBeTruthy();
    expect(detailBox).toBeTruthy();
    expect(Math.abs((listBox?.width || 0) - 380)).toBeLessThanOrEqual(2);
    expect((detailBox?.x || 0) >= (listBox?.x || 0) + (listBox?.width || 0) - 8).toBeTruthy();
    return;
  }

  const listBox = await list.boundingBox();
  const detailBox = await detail.boundingBox();
  expect(listBox && listBox.height > 0).toBeTruthy();
  expect(!detailBox || detailBox.height === 0 || detailBox.width === 0).toBeTruthy();
  await page.getByTestId("ca-row-ag_local").click();
  await expect(detail).toBeVisible();
  await expect(log).toBeVisible();
  const hiddenList = await list.boundingBox();
  expect(!hiddenList || hiddenList.height === 0 || hiddenList.width === 0).toBeTruthy();
  await page.getByTestId("ca-back").click();
  await expect(list).toBeVisible();
});
