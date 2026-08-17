import { expect, test } from "@playwright/test";

const undoShortcut = process.platform === "darwin" ? "Meta+Z" : "Control+Z";

test.beforeEach(async ({ page }) => {
  await page.goto("/demo/");
  await expect(page.getByRole("heading", { name: "Text canvas" })).toBeVisible();
});

async function canvasCenter(page) {
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  return { canvas, box, position: { x: box.width / 2, y: box.height / 2 } };
}

async function createLabel(page, text, position) {
  const canvas = page.getByTestId("canvas");
  await canvas.click({ position });
  const input = page.getByRole("textbox", { name: "New canvas label" });
  await input.fill(text);
  await input.press("Enter");
  await expect(input).toHaveCount(0);
}

test("converts an on-paper click into a committed text item", async ({ page }) => {
  const { canvas, box, position } = await canvasCenter(page);

  // The square paper is centered, so the far-left letterbox should stay inert.
  if (box.width > box.height + 20) {
    await canvas.click({ position: { x: 8, y: box.height / 2 } });
    await expect(page.getByRole("textbox")).toHaveCount(0);
  }

  await createLabel(page, "A quiet thought", position);
  await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();
});

test("edits existing text and moves through undo and redo history", async ({ page }) => {
  const { canvas, position } = await canvasCenter(page);
  await createLabel(page, "Alpha", position);

  await canvas.dblclick({ position: { x: position.x + 2, y: position.y + 2 } });
  const editInput = page.getByRole("textbox", { name: "Edit canvas label" });
  await expect(editInput).toHaveValue("Alpha");
  await editInput.fill("Beta");
  await editInput.press("Enter");

  await page.getByRole("button", { name: "Undo" }).click();
  await canvas.dblclick({ position: { x: position.x + 2, y: position.y + 2 } });
  await expect(editInput).toHaveValue("Alpha");
  await editInput.press("Escape");

  await page.getByRole("button", { name: "Redo" }).click();
  await canvas.dblclick({ position: { x: position.x + 2, y: position.y + 2 } });
  await expect(editInput).toHaveValue("Beta");
  await editInput.fill("");
  await editInput.press("Enter");
});

test("supports blur, keyboard history, clipboard, and IME input", async ({ page, context }) => {
  const { canvas, position } = await canvasCenter(page);

  await canvas.click({ position });
  const input = page.getByRole("textbox", { name: "New canvas label" });
  await input.fill("Blurred");
  await page.getByRole("heading", { name: "Text canvas" }).click();
  await expect(input).toHaveCount(0);

  await canvas.click({ position: { x: position.x, y: position.y + 40 } });
  const transient = page.getByRole("textbox", { name: "New canvas label" });
  await transient.fill("Transient");
  await transient.press(undoShortcut);
  await expect(transient).toHaveCount(0);

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText("Pasted"));
  await canvas.click({ position: { x: position.x, y: position.y + 80 } });
  const clipboardInput = page.getByRole("textbox", { name: "New canvas label" });
  await clipboardInput.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
  await expect(clipboardInput).toHaveValue("Pasted");
  await clipboardInput.press("Enter");

  await canvas.click({ position: { x: position.x, y: position.y + 120 } });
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
});

test("pans the paper while Space is held and the mouse is dragged", async ({ page }) => {
  const { canvas, box, position } = await canvasCenter(page);
  await createLabel(page, "Anchor", position);

  const start = { x: box.x + position.x, y: box.y + position.y };
  const delta = { x: 120, y: 60 };
  await page.keyboard.down("Space");
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + delta.x, start.y + delta.y, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up("Space");

  await canvas.dblclick({
    position: { x: position.x + delta.x + 2, y: position.y + delta.y + 2 },
  });
  await expect(page.getByRole("textbox", { name: "Edit canvas label" })).toHaveValue("Anchor");
});

test("zooms around the midpoint of a two-finger pinch", async ({ page }) => {
  const { canvas, position } = await canvasCenter(page);
  const labelPosition = { x: position.x + 100, y: position.y };
  await createLabel(page, "Pinch", labelPosition);

  await canvas.evaluate((element, center) => {
    const rect = element.getBoundingClientRect();
    const dispatch = (type, pointerId, x, y) => {
      element.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType: "touch",
        isPrimary: pointerId === 1,
        button: 0,
        clientX: rect.left + x,
        clientY: rect.top + y,
      }));
    };

    dispatch("pointerdown", 1, center.x - 50, center.y);
    dispatch("pointerdown", 2, center.x + 50, center.y);
    dispatch("pointermove", 1, center.x - 100, center.y);
    dispatch("pointermove", 2, center.x + 100, center.y);
    dispatch("pointerup", 1, center.x - 100, center.y);
    dispatch("pointerup", 2, center.x + 100, center.y);
  }, position);

  await canvas.dblclick({ position: { x: position.x + 202, y: position.y + 2 } });
  await expect(page.getByRole("textbox", { name: "Edit canvas label" })).toHaveValue("Pinch");
});

test("zooms around a trackpad pinch anchor", async ({ page }) => {
  const { canvas, position } = await canvasCenter(page);
  await createLabel(page, "Trackpad", { x: position.x + 100, y: position.y });

  await canvas.evaluate((element, center) => {
    const rect = element.getBoundingClientRect();
    element.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -Math.log(2) / 0.01,
      clientX: rect.left + center.x,
      clientY: rect.top + center.y,
    }));
  }, position);

  await canvas.dblclick({ position: { x: position.x + 202, y: position.y + 2 } });
  await expect(page.getByRole("textbox", { name: "Edit canvas label" })).toHaveValue("Trackpad");
});

test("selects and drags a label as one undoable move", async ({ page }) => {
  const { canvas, box, position } = await canvasCenter(page);
  await createLabel(page, "Move me", position);

  await canvas.click({ position: { x: position.x + 2, y: position.y + 2 } });
  await expect(canvas).toHaveCSS("cursor", "move");

  const start = { x: box.x + position.x + 2, y: box.y + position.y + 2 };
  const delta = { x: 80, y: 40 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + delta.x, start.y + delta.y, { steps: 6 });
  await page.mouse.up();

  await canvas.dblclick({
    position: { x: position.x + delta.x + 2, y: position.y + delta.y + 2 },
  });
  await expect(page.getByRole("textbox", { name: "Edit canvas label" })).toHaveValue("Move me");
  await page.getByRole("textbox", { name: "Edit canvas label" }).press("Escape");

  await page.getByRole("button", { name: "Undo" }).click();
  await canvas.dblclick({ position: { x: position.x + 2, y: position.y + 2 } });
  await expect(page.getByRole("textbox", { name: "Edit canvas label" })).toHaveValue("Move me");
  await page.getByRole("textbox", { name: "Edit canvas label" }).press("Escape");

  await page.getByRole("button", { name: "Redo" }).click();
  await canvas.dblclick({
    position: { x: position.x + delta.x + 2, y: position.y + delta.y + 2 },
  });
  await expect(page.getByRole("textbox", { name: "Edit canvas label" })).toHaveValue("Move me");
});
