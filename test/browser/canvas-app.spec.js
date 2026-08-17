import { expect, test } from "@playwright/test";

const undoShortcut = process.platform === "darwin" ? "Meta+Z" : "Control+Z";

// Playwright gives each test its own context, so browser storage starts empty.
test.beforeEach(async ({ page }) => {
  await page.goto("/app/");
  await expect(page.getByRole("radio", { name: "Text tool" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

async function createLabel(page, text) {
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  const input = page.getByRole("textbox", { name: "New canvas label" });
  await input.fill(text);
  await input.press("Enter");
  await expect(input).toHaveCount(0);
  return box;
}

function readCoordinates(text) {
  return text.split(",").map((part) => Number(part.trim()));
}

test("creates a label and reflects it in the panel, meta, and history", async ({ page }) => {
  await expect(page.locator("#empty-state")).toBeVisible();
  await createLabel(page, "Alpha");

  await expect(page.locator("#node-count")).toHaveText("1");
  await expect(page.locator("#doc-meta")).toHaveText("1 label · 4096 × 4096 page");
  await expect(page.locator(".node-text")).toHaveText("Alpha");
  await expect(page.locator("#empty-state")).toBeHidden();
  await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();

  await page.getByRole("button", { name: "Export" }).click();
  expect(JSON.parse(await page.locator("#json").inputValue()).nodes[0].text).toBe("Alpha");
});

test("selects from the panel, drags to move, and deletes with undo", async ({ page }) => {
  const canvas = page.getByTestId("canvas");
  const box = await createLabel(page, "Alpha");
  const deleteButton = page.getByRole("button", { name: "Delete selected label" });
  await expect(deleteButton).toBeDisabled();

  // Selecting from the panel switches to the move tool and centres the label.
  await page.locator(".node-item").click();
  await expect(page.getByRole("radio", { name: "Move tool" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(deleteButton).toBeEnabled();

  // Move to 100% so the 64px label is comfortably larger than the pointer target.
  await page.locator("#zoom-button").click();
  await page.getByRole("menuitem", { name: "100%" }).click();
  await expect(page.locator("#zoom-label")).toHaveText("100%");

  const before = readCoordinates(await page.locator(".node-coords").textContent());
  const originX = box.x + box.width / 2;
  const originY = box.y + box.height / 2;
  await page.mouse.move(originX + 20, originY + 20);
  await page.mouse.down();
  await page.mouse.move(originX + 80, originY + 60, { steps: 8 });
  await page.mouse.up();

  const after = readCoordinates(await page.locator(".node-coords").textContent());
  expect(Math.abs(after[0] - before[0] - 60)).toBeLessThanOrEqual(2);
  expect(Math.abs(after[1] - before[1] - 40)).toBeLessThanOrEqual(2);

  await canvas.press("Delete");
  await expect(page.locator("#node-count")).toHaveText("0");
  await expect(deleteButton).toBeDisabled();

  await page.keyboard.press(undoShortcut);
  await expect(page.locator("#node-count")).toHaveText("1");
  const restored = readCoordinates(await page.locator(".node-coords").textContent());
  expect(restored).toEqual(after);
});

test("switches tools by shortcut and zooms back to fit", async ({ page }) => {
  await page.getByRole("radio", { name: "Hand tool" }).click();
  await expect(page.getByRole("radio", { name: "Hand tool" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.keyboard.press("t");
  await expect(page.getByRole("radio", { name: "Text tool" })).toHaveAttribute(
    "aria-checked",
    "true",
  );

  const fitZoom = await page.locator("#zoom-label").textContent();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(page.locator("#zoom-label")).not.toHaveText(fitZoom);
  await page.locator("#zoom-button").click();
  await page.getByRole("menuitem", { name: "Zoom to fit" }).click();
  await expect(page.locator("#zoom-label")).toHaveText(fitZoom);
});

test("reports invalid imports without disturbing the document", async ({ page }) => {
  await createLabel(page, "Alpha");
  await page.locator("#json").fill('{"version": 2}');
  await page.getByRole("button", { name: "Import" }).click();

  await expect(page.locator("#message")).toHaveClass(/error/);
  await expect(page.locator("#node-count")).toHaveText("1");
  await expect(page.locator(".node-text")).toHaveText("Alpha");
});

test("restores the last document from browser storage on reload", async ({ page }) => {
  await createLabel(page, "Persisted");
  await expect(page.locator("#status-save")).toContainText("Saved in this browser ·");

  await page.reload();
  await expect(page.locator("#node-count")).toHaveText("1");
  await expect(page.locator(".node-text")).toHaveText("Persisted");
  // A restored document starts a fresh session, so there is nothing to undo.
  await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();
});
