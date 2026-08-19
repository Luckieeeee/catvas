import assert from "node:assert/strict";
import test from "node:test";

import {
  computeMyScriptHmac,
  MAX_RECOGNITION_POINTS,
  MAX_RECOGNITION_STROKES,
  MyScriptRecognitionService,
  parseMyScriptJiix,
  prepareRecognitionInput,
} from "../../server/myscript-recognition-service.js";

const textResult = {
  version: "3",
  type: "Raw Content",
  elements: [{
    type: "Text",
    label: "Hello",
    range: [{ from: { stroke: 0 }, to: { stroke: 0 } }],
    "bounding-box": { x: 0, y: 0, width: 10, height: 5 },
  }],
};

test("normalizes page strokes, scale, pressure, language, and local origin", () => {
  const prepared = prepareRecognitionInput({
    strokes: [
      {
        id: "stroke-a",
        points: [
          { x: 120, y: 90, pressure: 0.2 },
          { x: 130, y: 110, pressure: 0.7 },
        ],
      },
      {
        id: "stroke-b",
        points: [
          { x: 100, y: 80, pressure: 0 },
          { x: 115, y: 95 },
        ],
      },
    ],
  }, { inputDpi: 254, language: "fr_FR" });

  assert.deepEqual(prepared.origin, { x: 100, y: 80 });
  assert.ok(Math.abs(prepared.scale - 0.1) < Number.EPSILON);
  assert.deepEqual(prepared.request.strokes[0], {
    id: "stroke-a",
    x: [20, 30],
    y: [10, 30],
    p: [0.2, 0.7],
  });
  assert.deepEqual(prepared.request.strokes[1], {
    id: "stroke-b",
    x: [0, 15],
    y: [0, 15],
  });
  assert.equal(prepared.request.configuration.lang, "fr_FR");
  assert.deepEqual(
    prepared.request.configuration["raw-content"].classification.types,
    ["text", "math", "shape", "decoration", "drawing"],
  );
  assert.deepEqual(prepared.request.configuration["raw-content"].recognition.types, ["text", "math"]);
});

test("enforces recognition stroke and point limits", () => {
  assert.throws(
    () => prepareRecognitionInput({
      strokes: Array.from({ length: MAX_RECOGNITION_STROKES + 1 }, (_, index) => ({
        id: `stroke-${index}`,
        points: [{ x: 0, y: 0 }],
      })),
    }),
    (error) => error.code === "recognition_too_large" && error.statusCode === 413,
  );
  assert.throws(
    () => prepareRecognitionInput({
      strokes: [{
        id: "large",
        points: Array.from({ length: MAX_RECOGNITION_POINTS + 1 }, () => ({ x: 0, y: 0 })),
      }],
    }),
    (error) => error.code === "recognition_too_large" && error.statusCode === 413,
  );
});

test("computes the documented HMAC over the exact UTF-8 request body", () => {
  assert.equal(
    computeMyScriptHmac("app", "hmac", '{"hello":"world"}'),
    "11e7115d2cc6b25b7ee929c97e021ae34e003b4ba1be2d6e8c6c9bf7eefa61f6c372ef63ee00e67bab91cb6c144c1fbd61878eb1426b987ae3b3445be787a27f",
  );
});

test("parses complete text and math coverage into Markdown and page-space blocks", () => {
  const result = parseMyScriptJiix({
    version: "3",
    type: "Raw Content",
    elements: [
      {
        type: "Text",
        label: "The result is",
        range: [{ from: { stroke: 0 }, to: { stroke: 1 } }],
        "bounding-box": { x: 10, y: 5, width: 20, height: 8 },
      },
      {
        type: "Math",
        label: "$x^2 + 1$",
        range: [{ from: { stroke: 2 }, to: { stroke: 2 } }],
        "bounding-box": { x: 35, y: 5, width: 15, height: 8 },
      },
    ],
  }, {
    strokeCount: 3,
    origin: { x: 100, y: 200 },
    scale: 0.5,
  });

  assert.equal(result.status, "accepted");
  assert.equal(result.text, "The result is\n$x^2 + 1$");
  assert.deepEqual(result.blocks, [
    {
      type: "text",
      label: "The result is",
      bounds: { x: 120, y: 210, width: 40, height: 16 },
      strokeRanges: [{ from: 0, to: 1 }],
    },
    {
      type: "math",
      label: "x^2 + 1",
      bounds: { x: 170, y: 210, width: 30, height: 16 },
      strokeRanges: [{ from: 2, to: 2 }],
    },
  ]);
});

test("falls back for incomplete, unsupported, empty, and malformed JIIX", () => {
  const options = { strokeCount: 2, origin: { x: 0, y: 0 }, scale: 1 };
  assert.deepEqual(
    parseMyScriptJiix(textResult, options),
    { status: "fallback", reason: "incomplete_coverage" },
  );
  assert.deepEqual(
    parseMyScriptJiix({
      type: "Raw Content",
      elements: [{
        type: "Drawing",
        range: [{ from: { stroke: 0 }, to: { stroke: 1 } }],
        "bounding-box": { x: 0, y: 0, width: 10, height: 10 },
      }],
    }, options),
    { status: "fallback", reason: "unsupported_ink" },
  );
  assert.deepEqual(
    parseMyScriptJiix({ type: "Raw Content", elements: [] }, options),
    { status: "fallback", reason: "empty_result" },
  );
  assert.deepEqual(
    parseMyScriptJiix({ type: "Raw Content", elements: [{ type: "Text" }] }, options),
    { status: "fallback", reason: "malformed_response" },
  );
});

test("recognition service signs and transmits the exact body", async () => {
  let request;
  const service = new MyScriptRecognitionService({
    applicationKey: "application-key",
    hmacKey: "hmac-key",
    inputDpi: 254,
    language: "en_US",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(JSON.stringify(textResult), {
        status: 200,
        headers: { "Content-Type": "application/vnd.myscript.jiix" },
      });
    },
    warn: () => assert.fail("successful recognition must not warn"),
  });
  const result = await service.recognize({
    strokes: [{ id: "stroke-1", points: [{ x: 100, y: 200 }] }],
  });

  assert.equal(result.status, "accepted");
  assert.equal(request.url, "https://cloud.myscript.com/api/v4.0/iink/recognize/");
  assert.equal(request.options.headers.applicationKey, "application-key");
  assert.equal(
    request.options.headers.hmac,
    computeMyScriptHmac("application-key", "hmac-key", request.options.body),
  );
  assert.equal(JSON.parse(request.options.body).strokes[0].x[0], 0);
});

test("missing configuration, upstream failures, and timeout fail closed", async () => {
  const input = { strokes: [{ id: "stroke-1", points: [{ x: 1, y: 1 }] }] };
  await assert.rejects(
    new MyScriptRecognitionService().recognize(input),
    (error) => error.code === "recognition_unavailable" && error.statusCode === 503,
  );

  const warnings = [];
  const upstreamFailure = new MyScriptRecognitionService({
    applicationKey: "app",
    hmacKey: "key",
    fetchImpl: async () => new Response("denied", { status: 403 }),
    warn: (_message, details) => warnings.push(details),
  });
  await assert.rejects(
    upstreamFailure.recognize(input),
    (error) => error.code === "recognition_upstream_failed" && error.statusCode === 503,
  );
  assert.equal(warnings[0].category, "upstream_status");
  assert.equal(warnings[0].status, 403);
  assert.deepEqual(Object.keys(warnings[0]).sort(), ["category", "durationMs", "points", "status", "strokes"]);

  const timedOut = new MyScriptRecognitionService({
    applicationKey: "app",
    hmacKey: "key",
    timeoutMs: 100,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
    warn: () => {},
  });
  await assert.rejects(
    timedOut.recognize(input),
    (error) => error.code === "recognition_unavailable" && error.statusCode === 503,
  );
});
