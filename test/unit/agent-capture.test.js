import assert from "node:assert/strict";
import test from "node:test";

import {
  boundsForPoints,
  plainTextForAgentNodes,
  polygonIntersectsBounds,
  placeAgentResponse,
  recognizeAgentCommand,
  simplifyAgentGesture,
  suggestedAgentResponseAnchor,
} from "../../dist/src/index.js";

test("lasso gestures simplify, close, and intersect crossing visual bounds", () => {
  const polygon = simplifyAgentGesture([
    { x: 0, y: 0 }, { x: 5, y: 0.05 }, { x: 10, y: 0 },
    { x: 10, y: 10 }, { x: 0, y: 10 },
  ], 0.1, true);
  assert.deepEqual(polygon[0], polygon.at(-1));
  assert.deepEqual(boundsForPoints(polygon), { left: 0, top: 0, right: 10, bottom: 10 });
  assert.equal(polygonIntersectsBounds(polygon, { left: 9, top: 4, right: 12, bottom: 6 }), true);
  assert.equal(polygonIntersectsBounds(polygon, { left: 12, top: 12, right: 14, bottom: 14 }), false);
});

test("capture text keeps complete selected text in document order", () => {
  assert.equal(plainTextForAgentNodes([
    { id: "first", type: "text", x: 0, y: 0, text: "Complete first" },
    { id: "ink", type: "stroke", x: 0, y: 0, points: [{ x: 0, y: 0 }], width: 2, color: "black" },
    { id: "second", type: "text", x: 0, y: 0, text: "Complete second" },
  ]), "Complete first\nComplete second");
});

test("normalized one- and two-stroke question marks are recognized", () => {
  const stem = [
    { x: 10, y: 28 }, { x: 28, y: 10 }, { x: 56, y: 8 },
    { x: 78, y: 25 }, { x: 72, y: 44 }, { x: 49, y: 56 }, { x: 43, y: 72 },
  ];
  assert.equal(recognizeAgentCommand([{ points: stem }]), "question");
  assert.equal(recognizeAgentCommand([{ points: stem }, { points: [{ x: 43, y: 94 }] }]), "question");
  assert.equal(recognizeAgentCommand([{ points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] }]), undefined);
});

test("response anchors prefer right, then below, while remaining on-page", () => {
  assert.deepEqual(
    suggestedAgentResponseAnchor({ left: 100, top: 100, right: 200, bottom: 200 }, 1000, 1000),
    { x: 248, y: 100 },
  );
  assert.deepEqual(
    suggestedAgentResponseAnchor({ left: 850, top: 100, right: 990, bottom: 200 }, 1000, 1000),
    { x: 850, y: 248 },
  );
});

test("response placement tries right, left, and below before clamping", () => {
  assert.deepEqual(
    placeAgentResponse({ left: 100, top: 100, right: 200, bottom: 200 }, 300, 100, 1000, 1000),
    { x: 264, y: 100, direction: "right" },
  );
  assert.deepEqual(
    placeAgentResponse({ left: 700, top: 100, right: 900, bottom: 200 }, 300, 100, 1000, 1000),
    { x: 336, y: 100, direction: "left" },
  );
  assert.deepEqual(
    placeAgentResponse({ left: 200, top: 100, right: 800, bottom: 200 }, 300, 100, 1000, 1000),
    { x: 200, y: 264, direction: "below" },
  );
});
