import { expect, test } from "@playwright/test";

const undoShortcut = process.platform === "darwin" ? "Meta+Z" : "Control+Z";

test.beforeEach(async ({ page }) => {
  await page.goto("/demo/");
  await expect(page.getByRole("heading", { name: "Your canvases" })).toBeVisible();
  await page.getByRole("button", { name: "Create canvas" }).click();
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
    await expect(page.getByRole("textbox", { name: "New canvas label" })).toHaveCount(0);
  }

  await createLabel(page, "A quiet thought", position);
  await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();
});

test("switches to the stroke tool and draws one undoable movable object", async ({ page }) => {
  const { canvas, box, position } = await canvasCenter(page);
  const strokeTool = page.getByRole("button", { name: "Stroke" });
  await strokeTool.click();
  await expect(strokeTool).toHaveAttribute("aria-pressed", "true");
  await expect(canvas).toHaveCSS("cursor", "crosshair");

  const start = { x: box.x + position.x - 50, y: box.y + position.y };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 100, start.y + 40, { steps: 8 });
  await page.mouse.up();

  const snapshot = await page.evaluate(async () => {
    // The demo owns the controller; saving state is reflected by Undo becoming enabled.
    return document.querySelector("#canvas").style.cursor;
  });
  expect(snapshot).toBe("move");
  await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();
  await page.getByRole("button", { name: "Undo" }).click();
  await page.getByRole("button", { name: "Redo" }).click();
});

test("reuses emitted snapshots across renderer hot paths", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController } = await import("/dist/src/index.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "400px";
    canvas.style.height = "300px";
    document.body.append(canvas);

    const controller = new EditorController();
    const getSnapshot = controller.getSnapshot.bind(controller);
    let snapshotReads = 0;
    controller.getSnapshot = () => {
      snapshotReads += 1;
      return getSnapshot();
    };
    const renderer = new CanvasTextRenderer({ canvas, controller });

    controller.loadJSON({
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [{ id: "cached", type: "text", x: 2048, y: 2048, text: "Cached" }],
    });
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 1,
      pointerType: "mouse",
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2 + 1,
    }));
    renderer.render();
    renderer.selectTextNode("cached");
    window.dispatchEvent(new Event("resize"));

    const cursor = canvas.style.cursor;
    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return { cursor, snapshotReads };
  });

  expect(result).toEqual({ cursor: "move", snapshotReads: 1 });
});

test("hit-testing does not mutate the rendering context font", async ({ page }) => {
  const font = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController } = await import("/dist/src/index.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "400px";
    canvas.style.height = "300px";
    document.body.append(canvas);

    const controller = new EditorController();
    const renderer = new CanvasTextRenderer({ canvas, controller });
    controller.loadJSON({
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [{ id: "label", type: "text", x: 2048, y: 2048, text: "Label" }],
    });

    const context = canvas.getContext("2d");
    context.font = "13px serif";
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 1,
      pointerType: "mouse",
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    }));

    const renderingFont = context.font;
    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return renderingFont;
  });

  expect(font).toBe("13px serif");
});

test("selects text through a forgiving screen-space hit area", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const {
      CanvasTextRenderer,
      EditorController,
      textObject,
      worldToScreen,
    } = await import("/dist/src/index.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "500px";
    canvas.style.height = "400px";
    document.body.append(canvas);

    const controller = new EditorController({
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [{ id: "easy-target", type: "text", x: 1800, y: 1800, text: "Select me" }],
    });
    const renderer = new CanvasTextRenderer({ canvas, controller });
    const transform = renderer.getTransform();
    const node = controller.getSnapshot().nodes[0];
    const bounds = textObject.measureBox(node, transform.scale);
    const target = worldToScreen({
      x: bounds.left - 10 / transform.scale,
      y: (bounds.top + bounds.bottom) / 2,
    }, transform);
    const rect = canvas.getBoundingClientRect();
    const eventOptions = {
      bubbles: true,
      cancelable: true,
      pointerId: 51,
      pointerType: "mouse",
      button: 0,
      clientX: rect.left + target.x,
      clientY: rect.top + target.y,
    };
    canvas.dispatchEvent(new PointerEvent("pointermove", eventOptions));
    const hoverCursor = canvas.style.cursor;
    canvas.dispatchEvent(new PointerEvent("pointerdown", eventOptions));
    canvas.dispatchEvent(new PointerEvent("pointerup", eventOptions));
    const selectedId = renderer.getSelectedNodeId();

    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return { hoverCursor, selectedId };
  });

  expect(result).toEqual({ hoverCursor: "move", selectedId: "easy-target" });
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

test("pans the paper with a plain mouse wheel", async ({ page }) => {
  const { canvas, position } = await canvasCenter(page);
  await createLabel(page, "Wheel", position);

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
    element.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: -80,
      deltaY: -40,
      clientX: rect.left + center.x,
      clientY: rect.top + center.y,
    }));
  }, position);

  await canvas.dblclick({ position: { x: position.x + 82, y: position.y + 42 } });
  await expect(page.getByRole("textbox", { name: "Edit canvas label" })).toHaveValue("Wheel");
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

test("resizes a selected label from its handle as one undoable command", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const {
      CanvasTextRenderer,
      EditorController,
      textObject,
      worldToScreen,
    } = await import("/dist/src/index.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "500px";
    canvas.style.height = "400px";
    document.body.append(canvas);

    const controller = new EditorController({
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [{ id: "resizable", type: "text", x: 1500, y: 1800, text: "Resize me" }],
    });
    const renderer = new CanvasTextRenderer({ canvas, controller });
    renderer.selectTextNode("resizable");

    const transform = renderer.getTransform();
    const node = controller.getSnapshot().nodes[0];
    const bounds = textObject.measureBox(node, transform.scale);
    const startWorld = { x: bounds.right, y: bounds.bottom };
    const endWorld = {
      x: node.x + (startWorld.x - node.x) * 2,
      y: node.y + (startWorld.y - node.y) * 2,
    };
    const rect = canvas.getBoundingClientRect();
    const dispatch = (type, point) => {
      const screen = worldToScreen(point, transform);
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 41,
        pointerType: "mouse",
        button: 0,
        clientX: rect.left + screen.x,
        clientY: rect.top + screen.y,
      }));
    };
    dispatch("pointerdown", startWorld);
    dispatch("pointermove", endWorld);
    dispatch("pointerup", endWorld);
    const scaled = controller.toJSON().nodes[0].scale;
    renderer.undo();
    const undone = controller.toJSON().nodes[0].scale;
    renderer.redo();
    const redone = controller.toJSON().nodes[0].scale;

    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return { scaled, undone: undone ?? 1, redone };
  });

  expect(result.scaled).toBeCloseTo(2, 5);
  expect(result.undone).toBe(1);
  expect(result.redone).toBeCloseTo(2, 5);
});
