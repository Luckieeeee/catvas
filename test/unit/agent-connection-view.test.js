import assert from "node:assert/strict";
import test from "node:test";

import { recognitionStrokesFor } from "../../demo/scripts/agent-connection-view.js";

test("recognition stroke extraction applies anchors and object scale", () => {
  assert.deepEqual(recognitionStrokesFor([
    { id: "typed", type: "text", x: 1, y: 2, text: "ignored" },
    {
      id: "ink",
      type: "stroke",
      x: 100,
      y: 200,
      scale: 2,
      width: 4,
      color: "black",
      points: [
        { x: 0, y: 0, pressure: 0.25 },
        { x: 10, y: 15 },
      ],
    },
  ]), [{
    id: "ink",
    points: [
      { x: 100, y: 200, pressure: 0.25 },
      { x: 120, y: 230 },
    ],
  }]);
});
