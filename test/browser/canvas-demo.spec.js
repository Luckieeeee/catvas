import { expect, test } from "@playwright/test";

const emptyDocument = JSON.stringify({
  version: 1,
  page: { width: 4096, height: 4096 },
  nodes: [],
});

test.beforeEach(async ({ page }) => {
  await page.goto("/demo/");
  await expect(page.getByRole("heading", { name: "Canvas text document" })).toBeVisible();
});

test("complete create, export, load, edit, undo, and redo flow", async ({ page }) => {
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const x = box.width / 2;
  const y = box.height / 2;

  await canvas.click({ position: { x, y } });
  const input = page.getByRole("textbox", { name: "New canvas label" });
  await input.fill("Alpha");
  await input.press("Enter");
  await expect(input).toHaveCount(0);

  await page.getByRole("button", { name: "Export JSON" }).click();
  const saved = await page.locator("#json").inputValue();
  expect(JSON.parse(saved).nodes[0].text).toBe("Alpha");

  // One undo removes the label, proving Enter plus the following focus change
  // did not record a duplicate commit. Redo restores the exported state.
  await page.getByRole("button", { name: "Undo" }).click();
  await page.getByRole("button", { name: "Export JSON" }).click();
  expect(JSON.parse(await page.locator("#json").inputValue()).nodes).toHaveLength(0);
  await page.getByRole("button", { name: "Redo" }).click();

  await page.locator("#json").fill(emptyDocument);
  await page.getByRole("button", { name: "Import JSON" }).click();
  await page.getByRole("button", { name: "Export JSON" }).click();
  expect(JSON.parse(await page.locator("#json").inputValue()).nodes).toHaveLength(0);

  await page.locator("#json").fill(saved);
  await page.getByRole("button", { name: "Import JSON" }).click();
  await canvas.click({ position: { x: x + 4, y: y + 4 } });
  const editInput = page.getByRole("textbox", { name: "Edit canvas label" });
  await expect(editInput).toHaveValue("Alpha");
  await editInput.fill("Beta");
  await editInput.press("Enter");

  await page.getByRole("button", { name: "Undo" }).click();
  await page.getByRole("button", { name: "Export JSON" }).click();
  expect(JSON.parse(await page.locator("#json").inputValue()).nodes[0].text).toBe("Alpha");

  await page.getByRole("button", { name: "Redo" }).click();
  await page.getByRole("button", { name: "Export JSON" }).click();
  expect(JSON.parse(await page.locator("#json").inputValue()).nodes[0].text).toBe("Beta");
});

test("editing supports overlap order, Escape, empty removal, blur, clipboard, and IME", async ({ page, context }) => {
  const overlapping = {
    version: 1,
    page: { width: 4096, height: 4096 },
    nodes: [
      { id: "bottom", type: "text", x: 100, y: 100, text: "Bottom" },
      { id: "top", type: "text", x: 100, y: 100, text: "Top" },
    ],
  };
  await page.locator("#json").fill(JSON.stringify(overlapping));
  await page.getByRole("button", { name: "Import JSON" }).click();

  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  const size = Math.min(box.width, box.height);
  const pageX = (box.width - size) / 2;
  const pageY = (box.height - size) / 2;
  const scale = size / 4096;
  // Stay well inside both browser-measured glyph boxes after CSS-pixel rounding.
  const position = { x: pageX + 120 * scale, y: pageY + 130 * scale };

  await canvas.click({ position });
  const editInput = page.getByRole("textbox", { name: "Edit canvas label" });
  await expect(editInput).toHaveValue("Top");
  await editInput.fill("Cancelled");
  await editInput.press("Escape");
  await canvas.click({ position });
  await expect(editInput).toHaveValue("Top");
  await editInput.fill("");
  await editInput.press("Enter");

  await canvas.click({ position });
  await expect(editInput).toHaveValue("Bottom");
  await editInput.press("Escape");

  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  const createInput = page.getByRole("textbox", { name: "New canvas label" });
  await createInput.fill("Blurred");
  await page.getByRole("heading", { name: "Canvas text document" }).click();
  await expect(createInput).toHaveCount(0);

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText("Pasted"));
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 + 40 } });
  const clipboardInput = page.getByRole("textbox", { name: "New canvas label" });
  await clipboardInput.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
  await expect(clipboardInput).toHaveValue("Pasted");
  await clipboardInput.press("Enter");

  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 + 80 } });
  const imeInput = page.getByRole("textbox", { name: "New canvas label" });
  await imeInput.dispatchEvent("compositionstart", { data: "に" });
  await imeInput.evaluate((element) => {
    element.value = "日本";
    element.dispatchEvent(new InputEvent("input", { bubbles: true, data: "日本", isComposing: true }));
    element.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      key: "Enter",
      code: "Enter",
      isComposing: true,
    }));
  });
  await expect(imeInput).toBeVisible();
  await imeInput.dispatchEvent("compositionend", { data: "日本" });
  await imeInput.press("Enter");

  await page.getByRole("button", { name: "Export JSON" }).click();
  const texts = JSON.parse(await page.locator("#json").inputValue()).nodes.map((node) => node.text);
  expect(texts).toEqual(["Bottom", "Blurred", "Pasted", "日本"]);
});

test("history shortcut commits an active edit before undoing it", async ({ page }) => {
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  const input = page.getByRole("textbox", { name: "New canvas label" });
  await input.fill("Transient");
  await input.press(process.platform === "darwin" ? "Meta+Z" : "Control+Z");
  await expect(input).toHaveCount(0);
  await page.getByRole("button", { name: "Export JSON" }).click();
  expect(JSON.parse(await page.locator("#json").inputValue()).nodes).toHaveLength(0);
  await expect(page.getByRole("button", { name: "Redo" })).toBeEnabled();
});
