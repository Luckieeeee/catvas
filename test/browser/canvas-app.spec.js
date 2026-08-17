import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/demo/");
  await expect(page.getByRole("heading", { name: "Text canvas" })).toBeVisible();
});

async function createLabel(page, text) {
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  const input = page.getByRole("textbox", { name: "New canvas label" });
  await input.fill(text);
  await input.press("Enter");
  return { canvas, box };
}

test("does not save until the Save button is clicked", async ({ page }) => {
  await page.getByRole("textbox", { name: "Canvas title" }).fill("Unsaved test canvas");
  await createLabel(page, "Temporary");
  await expect(page.locator("#save-status")).toHaveText("Unsaved canvas");

  await page.reload();
  await expect(page.locator("#save-status")).toHaveText("Not saved");
  await expect(page.getByRole("combobox", { name: "Saved canvases" })).toHaveValue("");
});

test("saves versions and can load an older snapshot", async ({ page }) => {
  const title = `Versioned canvas ${Date.now()}`;
  await page.getByRole("textbox", { name: "Canvas title" }).fill(title);
  const { canvas, box } = await createLabel(page, "First version");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");

  await canvas.dblclick({ position: { x: box.width / 2 + 2, y: box.height / 2 + 2 } });
  const editInput = page.getByRole("textbox", { name: "Edit canvas label" });
  await editInput.fill("Second version");
  await editInput.press("Enter");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#save-status")).toContainText("Version 2 · Saved");

  const versionPicker = page.getByRole("combobox", { name: "Saved version" });
  await expect(versionPicker.locator("option")).toHaveCount(2);
  await versionPicker.selectOption("1");
  await page.getByRole("button", { name: "Load" }).click();
  await expect(page.locator("#save-status")).toHaveText("Viewing version 1 of 2");

  await canvas.dblclick({ position: { x: box.width / 2 + 2, y: box.height / 2 + 2 } });
  await expect(editInput).toHaveValue("First version");
  await editInput.press("Escape");

  await page.reload();
  const canvasPicker = page.getByRole("combobox", { name: "Saved canvases" });
  await canvasPicker.selectOption({ label: `${title} · v2` });
  await expect(versionPicker.locator("option")).toHaveCount(2);
});
