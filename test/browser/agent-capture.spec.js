import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/canvas/");
});

test("agent lasso captures full semantics, question ink, and a bounded clean PNG", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController, worldToScreen } = await import("/dist/src/index.js");
    const { createWorldStroke } = await import("/test/browser/browser-test-utils.js");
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
    const stroke = createWorldStroke({ canvas, transform, worldToScreen });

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
    const { createWorldStroke } = await import("/test/browser/browser-test-utils.js");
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
    const stroke = createWorldStroke({ canvas, transform, worldToScreen });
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

test("discard removes question ink without changing the document", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController, worldToScreen } = await import("/dist/src/index.js");
    const { createWorldStroke } = await import("/test/browser/browser-test-utils.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "500px";
    canvas.style.height = "500px";
    document.body.append(canvas);
    const controller = new EditorController({
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [{
        id: "existing-stroke",
        type: "stroke",
        x: 1400,
        y: 1400,
        points: [{ x: 0, y: 0 }, { x: 200, y: 200 }],
        width: 12,
        color: "#222222",
      }],
    });
    let resolveReview;
    const review = new Promise((resolve) => { resolveReview = resolve; });
    const renderer = new CanvasTextRenderer({
      canvas,
      controller,
      initialTool: "agent",
      agentInactivityMs: 20,
      onAgentRunStateChange: (state) => {
        if (state === "review") resolveReview();
      },
      onAgentCapture: (_capture, responder) => responder.complete("A response to discard."),
    });
    const transform = renderer.getTransform();
    const stroke = createWorldStroke({ canvas, transform, worldToScreen });
    stroke([
      { x: 1300, y: 1300 }, { x: 1800, y: 1300 },
      { x: 1800, y: 1800 }, { x: 1300, y: 1800 }, { x: 1300, y: 1300 },
    ], 61);
    stroke([
      { x: 1500, y: 1450 }, { x: 1550, y: 1400 }, { x: 1620, y: 1400 },
      { x: 1670, y: 1450 }, { x: 1600, y: 1530 }, { x: 1600, y: 1580 },
    ], 62);
    stroke([{ x: 1600, y: 1650 }], 63);

    await review;
    const beforeDiscard = controller.toJSON().nodes.map((node) => node.id);
    const discarded = renderer.discardAgentResponse();
    const afterDiscard = controller.toJSON().nodes.map((node) => node.id);
    const runState = renderer.getAgentRunState();
    const canUndo = controller.canUndo();
    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return { beforeDiscard, discarded, afterDiscard, runState, canUndo };
  });

  expect(result).toEqual({
    beforeDiscard: ["existing-stroke"],
    discarded: true,
    afterDiscard: ["existing-stroke"],
    runState: "idle",
    canUndo: false,
  });
});

test("streams an add-only response, accepts it, and undoes only the response", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController, worldToScreen } = await import("/dist/src/index.js");
    const { createWorldStroke } = await import("/test/browser/browser-test-utils.js");
    const canvas = document.createElement("canvas");
    canvas.style.width = "600px";
    canvas.style.height = "500px";
    document.body.append(canvas);
    const controller = new EditorController({
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [{ id: "question", type: "text", x: 1500, y: 1500, text: "What is two plus two?" }],
    });
    const states = [];
    let resolveReview;
    const review = new Promise((resolve) => { resolveReview = resolve; });
    const renderer = new CanvasTextRenderer({
      canvas,
      controller,
      initialTool: "agent",
      agentInactivityMs: 20,
      onAgentRunStateChange: (state) => {
        states.push(state);
        if (state === "review") resolveReview();
      },
      onAgentCapture: async (capture, responder) => {
        if (capture.recognizedCommand === "question") {
          responder.appendText("Two plus ");
          await new Promise((resolve) => setTimeout(resolve, 5));
          responder.appendText("two is four.");
        } else {
          responder.appendText("This selection contains a math prompt.");
        }
        responder.complete();
      },
    });
    const transform = renderer.getTransform();
    const stroke = createWorldStroke({ canvas, transform, worldToScreen });
    stroke([
      { x: 1400, y: 1400 }, { x: 2400, y: 1400 },
      { x: 2400, y: 1800 }, { x: 1400, y: 1800 }, { x: 1400, y: 1400 },
    ], 51);
    stroke([
      { x: 1850, y: 1470 }, { x: 1880, y: 1445 }, { x: 1920, y: 1445 },
      { x: 1950, y: 1470 }, { x: 1940, y: 1500 }, { x: 1905, y: 1520 },
      { x: 1900, y: 1550 },
    ], 52);
    stroke([{ x: 1900, y: 1600 }], 53);

    await review;
    const beforeAccept = controller.toJSON();
    const accepted = renderer.acceptAgentResponse();
    const acceptedDocument = controller.toJSON();
    const response = acceptedDocument.nodes.at(-1);
    const loaded = new EditorController(acceptedDocument);
    const reloaded = loaded.toJSON();
    controller.undo();
    const undone = controller.toJSON();
    loaded.destroy();
    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return {
      states,
      beforeAcceptTypes: beforeAccept.nodes.map((node) => node.type),
      accepted,
      response,
      reloaded,
      undoneTypes: undone.nodes.map((node) => node.type),
      undoneTexts: undone.nodes.filter((node) => node.type === "text").map((node) => node.text),
    };
  });

  expect(result.states).toEqual(expect.arrayContaining(["capturing", "thinking", "streaming", "review", "idle"]));
  expect(result.beforeAcceptTypes).toEqual(["text"]);
  expect(result.accepted).toBe(true);
  expect(result.response).toMatchObject({
    type: "text",
    text: "Two plus two is four.",
    fontFamily: "handwritten",
    fontSize: 48,
    maxWidth: 760,
  });
  expect(result.reloaded.nodes.at(-1)).toEqual(result.response);
  expect(result.undoneTypes).toEqual(["text"]);
  expect(result.undoneTexts).toEqual(["What is two plus two?"]);
});

test("previews mixed edits, stops late output, and accepts one atomic history entry", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { CanvasTextRenderer, EditorController, worldToScreen } = await import("/dist/src/index.js");
    const { createWorldStroke } = await import("/test/browser/browser-test-utils.js");
    const original = {
      version: 1,
      page: { width: 4096, height: 4096 },
      nodes: [
        { id: "title", type: "text", x: 1100, y: 1100, text: "Before" },
        { id: "ink", type: "stroke", x: 1300, y: 1400, points: [{ x: 0, y: 0 }, { x: 80, y: 80 }], width: 18, color: "black" },
      ],
    };
    const controller = new EditorController(original);
    const canvas = document.createElement("canvas");
    canvas.style.width = "600px";
    canvas.style.height = "500px";
    document.body.append(canvas);
    let activeResponder;
    let stopNotified = false;
    let resolveStreaming;
    const streaming = new Promise((resolve) => { resolveStreaming = resolve; });
    const renderer = new CanvasTextRenderer({
      canvas,
      controller,
      initialTool: "agent",
      agentInactivityMs: 10,
      onAgentRunStateChange: (state) => {
        if (state === "streaming") resolveStreaming();
      },
      onAgentCapture: async (capture, responder) => {
        activeResponder = responder;
        let release;
        const stopped = new Promise((resolve) => { release = resolve; });
        responder.onStopRequested(() => {
          stopNotified = true;
          release();
        });
        responder.applyOperations([
          { version: 1, operationId: "edit", sequence: 1, type: "update", nodeId: "title", expectedRevision: 0, changes: { text: "Previewed" } },
          { version: 1, operationId: "move", sequence: 2, type: "transform", nodeId: "title", expectedRevision: 1, x: 1500, scale: 1.25 },
          { version: 1, operationId: "delete", sequence: 3, type: "remove", nodeId: "ink", expectedRevision: 0 },
          { version: 1, operationId: "add", sequence: 4, type: "add", node: { id: "answer", type: "text", x: 1500, y: 1700, text: "New" } },
        ]);
        await stopped;
      },
    });
    const transform = renderer.getTransform();
    const stroke = createWorldStroke({ canvas, transform, worldToScreen });
    stroke([
      { x: 900, y: 900 }, { x: 1900, y: 900 }, { x: 1900, y: 1900 },
      { x: 900, y: 1900 }, { x: 900, y: 900 },
    ], 81);
    stroke([{ x: 1200, y: 1000 }, { x: 1250, y: 1050 }], 82);

    await streaming;
    const committedWhileStreaming = controller.toJSON();
    const previewBeforeStop = renderer.getAgentPreviewSnapshot();
    const stopped = renderer.stopAgentResponse();
    activeResponder.applyOperations([
      { version: 1, operationId: "late", sequence: 5, type: "add", node: { id: "late", type: "text", x: 10, y: 10, text: "Too late" } },
    ]);
    const previewAfterStop = renderer.getAgentPreviewSnapshot();
    const accepted = renderer.acceptAgentResponse();
    const acceptedDocument = controller.toJSON();
    controller.undo();
    const undone = controller.toJSON();
    controller.redo();
    const redone = controller.toJSON();
    renderer.destroy();
    controller.destroy();
    canvas.remove();
    return {
      committedWhileStreaming,
      previewBeforeStop,
      previewAfterStop,
      stopped,
      stopNotified,
      accepted,
      acceptedDocument,
      undone,
      redone,
    };
  });

  expect(result.committedWhileStreaming).toEqual({
    version: 1,
    page: { width: 4096, height: 4096 },
    nodes: expect.arrayContaining([
      expect.objectContaining({ id: "title", text: "Before" }),
      expect.objectContaining({ id: "ink" }),
    ]),
  });
  expect(result.previewBeforeStop.nodes.map(({ id }) => id)).toEqual(["title", "answer"]);
  expect(result.previewBeforeStop.nodes[0]).toMatchObject({ text: "Previewed", x: 1500, scale: 1.25 });
  expect(result.previewAfterStop).toEqual(result.previewBeforeStop);
  expect(result.previewAfterStop.nodes.some(({ id }) => id === "late")).toBe(false);
  expect(result.stopped).toBe(true);
  expect(result.stopNotified).toBe(true);
  expect(result.accepted).toBe(true);
  expect(result.acceptedDocument).toEqual(result.previewBeforeStop);
  expect(result.undone.nodes.map(({ id }) => id)).toEqual(["title", "ink"]);
  expect(result.undone.nodes[0].text).toBe("Before");
  expect(result.redone).toEqual(result.acceptedDocument);
});
