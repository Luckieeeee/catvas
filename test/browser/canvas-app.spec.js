import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/canvas/");
  await expect(page.getByRole("heading", { name: "Your canvases" })).toBeVisible();
  await page.getByRole("button", { name: "Create canvas" }).click();
  await expect(page.getByRole("textbox", { name: "Canvas title" })).toHaveValue("Untitled");
  await expect(page).toHaveURL(/\/canvas\/[0-9a-f-]+$/u);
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
  await expect(page.getByRole("heading", { name: "Your canvases" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Unsaved test canvas" })).toHaveCount(0);
});

test("saves new versions and reopens the latest snapshot from the library", async ({ page }) => {
  const title = `Versioned canvas ${Date.now()}`;
  await page.getByRole("textbox", { name: "Canvas title" }).fill(title);
  const { canvas, box } = await createLabel(page, "First version");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");
  const savedUrl = page.url();

  await canvas.dblclick({ position: { x: box.width / 2 + 2, y: box.height / 2 + 2 } });
  const editInput = page.getByRole("textbox", { name: "Edit canvas label" });
  await editInput.fill("Second version");
  await editInput.press("Enter");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#save-status")).toContainText("Version 2 · Saved");

  await expect(page.getByRole("combobox", { name: "Saved version" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Load" })).toHaveCount(0);
  await page.getByRole("button", { name: "Back to your canvases" }).click();
  const savedCard = page.getByRole("button", { name: `Open ${title}` });
  await expect(savedCard).toBeVisible();
  await expect(savedCard.locator("canvas")).toHaveCount(1);
  await expect(savedCard).toContainText("Version 2");
  await savedCard.click();
  await expect(page).toHaveURL(savedUrl);
  await canvas.dblclick({ position: { x: box.width / 2 + 2, y: box.height / 2 + 2 } });
  await expect(editInput).toHaveValue("Second version");
  await editInput.press("Escape");
});

test("opens a saved canvas directly from its canvas-specific URL", async ({ page }) => {
  const title = `Direct URL canvas ${Date.now()}`;
  await page.getByRole("textbox", { name: "Canvas title" }).fill(title);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const canvasUrl = page.url();

  await page.goto("/canvas/");
  await expect(page.getByRole("heading", { name: "Your canvases" })).toBeVisible();
  await page.goto(canvasUrl);

  await expect(page.getByRole("textbox", { name: "Canvas title" })).toHaveValue(title);
  await expect(page).toHaveURL(canvasUrl);
});

test("keeps the title editable and falls back to Untitled when cleared", async ({ page }) => {
  const titleInput = page.getByRole("textbox", { name: "Canvas title" });
  await titleInput.fill("");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  await expect(titleInput).toHaveValue("Untitled");
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");
});

test("returns to a local library with a preview card", async ({ page }) => {
  const title = `Library canvas ${Date.now()}`;
  await page.getByRole("textbox", { name: "Canvas title" }).fill(title);
  await createLabel(page, "Shown in the preview");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  await page.getByRole("button", { name: "Back to your canvases" }).click();

  const savedCard = page.getByRole("button", { name: `Open ${title}` });
  await expect(savedCard).toBeVisible();
  await expect(savedCard).toContainText("1 item · Version 1");
});
