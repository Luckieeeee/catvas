import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/demo/");
});

test("agent lasso captures full semantics, question ink, and a bounded clean PNG", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController, worldToScreen } = await import("/dist/src/index.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "600px";
    canvas.style.height = "500px";
    document.body.append(canvas);
    const controller = new EditorController({
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [
        { id: "partial", type: "text", x: 1600, y: 1600, text: "The complete semantic text" },
        { id: "outside", type: "text", x: 3000, y: 3000, text: "Outside" },
      ],
    });
    let resolveCapture;
    const capturePromise = new Promise((resolve) => { resolveCapture = resolve; });
    const renderer = new CanvasTextRenderer({
      canvas,
      controller,
      initialTool: "agent",
      agentInactivityMs: 20,
      onAgentCapture: resolveCapture,
    });
    const transform = renderer.getTransform();
    const rect = canvas.getBoundingClientRect();
    const dispatch = (type, point, pointerId) => {
      const screen = worldToScreen(point, transform);
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType: "mouse",
        button: 0,
        clientX: rect.left + screen.x,
        clientY: rect.top + screen.y,
      }));
    };
    const stroke = (points, pointerId) => {
      dispatch("pointerdown", points[0], pointerId);
      for (const point of points.slice(1)) dispatch("pointermove", point, pointerId);
      dispatch("pointerup", points.at(-1), pointerId);
    };

    // The right edge crosses the label; it does not contain the whole text box.
    stroke([
      { x: 1500, y: 1500 }, { x: 1740, y: 1500 },
      { x: 1740, y: 1760 }, { x: 1500, y: 1760 }, { x: 1500, y: 1500 },
    ], 31);
    stroke([
      { x: 1550, y: 1560 }, { x: 1580, y: 1535 }, { x: 1620, y: 1535 },
      { x: 1650, y: 1560 }, { x: 1640, y: 1590 }, { x: 1605, y: 1610 },
      { x: 1600, y: 1640 },
    ], 32);
    stroke([{ x: 1600, y: 1690 }], 33);

    const capture = await capturePromise;
    const result = {
      selectedIds: capture.selectedNodes.map((node) => node.id),
      plainText: capture.plainText,
      recognizedCommand: capture.recognizedCommand,
      polygonClosed: JSON.stringify(capture.lasso.polygon[0]) === JSON.stringify(capture.lasso.polygon.at(-1)),
      pngType: capture.croppedPng.blob.type,
      pngWidth: capture.croppedPng.width,
      pngHeight: capture.croppedPng.height,
      persistedNodeIds: controller.toJSON().nodes.map((node) => node.id),
    };
    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return result;
  });

  expect(result).toMatchObject({
    selectedIds: ["partial"],
    plainText: "The complete semantic text",
    recognizedCommand: "question",
    polygonClosed: true,
    pngType: "image/png",
    persistedNodeIds: ["partial", "outside"],
  });
  expect(Math.max(result.pngWidth, result.pngHeight)).toBeLessThanOrEqual(1600);
});

test("Escape cancels draft lasso and annotations before dispatch", async ({ page }) => {
  const captures = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController, worldToScreen } = await import("/dist/src/index.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "400px";
    canvas.style.height = "400px";
    document.body.append(canvas);
    const controller = new EditorController();
    let captureCount = 0;
    const renderer = new CanvasTextRenderer({
      canvas,
      controller,
      initialTool: "agent",
      agentInactivityMs: 20,
      onAgentCapture: () => { captureCount += 1; },
    });
    const transform = renderer.getTransform();
    const rect = canvas.getBoundingClientRect();
    const dispatch = (type, point, pointerId) => {
      const screen = worldToScreen(point, transform);
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true, pointerId, pointerType: "mouse", button: 0,
        clientX: rect.left + screen.x, clientY: rect.top + screen.y,
      }));
    };
    const stroke = (points, pointerId) => {
      dispatch("pointerdown", points[0], pointerId);
      for (const point of points.slice(1)) dispatch("pointermove", point, pointerId);
      dispatch("pointerup", points.at(-1), pointerId);
    };
    stroke([
      { x: 1000, y: 1000 }, { x: 2000, y: 1000 },
      { x: 2000, y: 2000 }, { x: 1000, y: 2000 },
    ], 41);
    stroke([{ x: 1400, y: 1400 }, { x: 1600, y: 1600 }], 42);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return captureCount;
  });
  expect(captures).toBe(0);
});
