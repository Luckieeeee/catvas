import assert from "node:assert/strict";
import test from "node:test";

import {
  activateObject,
  canvasToolFor,
  computeBackingStoreSize,
  computeFitTransform,
  hitTestLabels,
  isPointOnPage,
  layoutText,
  measureTextBounds,
  screenToWorld,
  worldToScreen,
} from "../../dist/src/index.js";

const fakeContext = {
  measureText(text) {
    return {
      width: text.length * 32,
      actualBoundingBoxAscent: 48,
      actualBoundingBoxDescent: 16,
      actualBoundingBoxLeft: 2,
      actualBoundingBoxRight: text.length * 32 - 2,
    };
  },
};

test("registered tools own cursors and type-safe object activation", () => {
  const edits = [];
  const controller = { beginEdit: (id) => edits.push(id) };
  const textTool = canvasToolFor("text");

  assert.equal(textTool.cursor, "text");
  assert.equal(canvasToolFor("stroke").cursor, "crosshair");
  assert.equal(canvasToolFor("select").cursor, "default");
  assert.equal(activateObject(
    textTool,
    controller,
    { id: "label", type: "text", x: 0, y: 0, text: "Label" },
  ), true);
  assert.equal(activateObject(
    textTool,
    controller,
    { id: "line", type: "stroke", x: 0, y: 0, points: [], width: 1, color: "#000" },
  ), false);
  assert.deepEqual(edits, ["label"]);
  assert.throws(() => canvasToolFor("unknown"), /Unknown canvas tool/);
});

test("fit transform centers the page and round-trips coordinates across viewports", () => {
  for (const [width, height] of [[800, 600], [320, 900], [1440, 900], [1, 1]]) {
    const transform = computeFitTransform(width, height, 4096, 4096);
    const point = { x: 1234.5, y: 3456.75 };
    const restored = screenToWorld(worldToScreen(point, transform), transform);
    assert.ok(Math.abs(restored.x - point.x) < 1e-9);
    assert.ok(Math.abs(restored.y - point.y) < 1e-9);
    assert.equal(transform.pageWidth * transform.scale <= width + 1e-9, true);
    assert.equal(transform.pageHeight * transform.scale <= height + 1e-9, true);
  }
});

test("backing store follows viewport CSS size and DPR instead of page size", () => {
  assert.deepEqual(computeBackingStoreSize(800, 600, 1), { width: 800, height: 600 });
  assert.deepEqual(computeBackingStoreSize(800, 600, 2), { width: 1600, height: 1200 });
  assert.deepEqual(computeBackingStoreSize(375.5, 667.25, 3), { width: 1127, height: 2002 });
});

test("page boundary accepts page points and rejects letterboxed space", () => {
  const transform = computeFitTransform(800, 600, 4096, 4096);
  assert.equal(isPointOnPage(screenToWorld({ x: 99, y: 0 }, transform), transform), false);
  assert.equal(isPointOnPage(screenToWorld({ x: 100, y: 100 }, transform), transform), true);
  assert.equal(isPointOnPage({ x: 4097, y: 10 }, transform), false);
});

test("measured ascent converts stored top-left y to a canvas baseline", () => {
  assert.deepEqual(measureTextBounds(fakeContext, { x: 100, y: 200, text: "abc" }), {
    left: 98,
    top: 200,
    right: 194,
    bottom: 264,
    baseline: 248,
  });
});

test("text bounds scale uniformly from the stored top-left anchor", () => {
  assert.deepEqual(measureTextBounds(
    fakeContext,
    { x: 100, y: 200, text: "abc", scale: 2 },
  ), {
    left: 96,
    top: 200,
    right: 288,
    bottom: 328,
    baseline: 296,
  });
});

test("overlapping labels hit-test in reverse document render order", () => {
  const nodes = [
    { id: "bottom", type: "text", x: 100, y: 100, text: "bottom" },
    { id: "top", type: "text", x: 100, y: 100, text: "top" },
  ];
  assert.equal(hitTestLabels(fakeContext, nodes, { x: 110, y: 110 })?.id, "top");
  assert.equal(hitTestLabels(fakeContext, nodes, { x: 10, y: 10 }), undefined);
});

test("text layout honors hard breaks, width wrapping, and multiline hit bounds", () => {
  const node = {
    id: "wrapped",
    type: "text",
    x: 100,
    y: 200,
    text: "aa bb\ncc",
    maxWidth: 70,
  };
  const layout = layoutText(fakeContext, node);
  assert.deepEqual(layout.lines.map(({ text }) => text), ["aa", "bb", "cc"]);
  assert.equal(layout.width, 64);
  assert.equal(layout.lines[1].baseline, 48 + 64 * 1.2);
  assert.equal(measureTextBounds(fakeContext, node).bottom, 200 + 64 + 2 * 64 * 1.2);
  assert.equal(hitTestLabels(fakeContext, [node], { x: 110, y: 330 })?.id, "wrapped");
});

test("styled measurement restores a caller-owned canvas font", () => {
  const context = {
    ...fakeContext,
    font: "13px serif",
  };
  layoutText(context, {
    text: "handwritten",
    fontFamily: "handwritten",
    fontSize: 40,
  });
  assert.equal(context.font, "13px serif");
});
