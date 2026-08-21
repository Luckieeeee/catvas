import assert from "node:assert/strict";
import test from "node:test";

import {
  CanvasStore,
  CanvasVersionConflictError,
} from "../../server/database/canvas-store.js";

const firstDate = new Date("2026-08-16T10:00:00.000Z");
const secondDate = new Date("2026-08-16T10:05:00.000Z");

function documentWithText(text) {
  return {
    version: 1,
    page: { width: 4096, height: 4096 },
    nodes: [{ id: "text-1", type: "text", x: 100, y: 200, text }],
  };
}

test("each explicit save creates an immutable version and advances updatedAt", (t) => {
  const dates = [firstDate, secondDate];
  const store = new CanvasStore(":memory:", {
    clock: () => dates.shift(),
    createId: () => "canvas-1",
  });
  t.after(() => store.close());

  const first = store.saveCanvas({
    title: "Ideas",
    document: documentWithText("First"),
  });
  const second = store.saveCanvas({
    id: first.id,
    title: "Ideas renamed",
    expectedVersion: first.currentVersion,
    document: documentWithText("Second"),
  });

  assert.deepEqual(first, {
    id: "canvas-1",
    title: "Ideas",
    currentVersion: 1,
    createdAt: firstDate.toISOString(),
    updatedAt: firstDate.toISOString(),
  });
  assert.equal(second.currentVersion, 2);
  assert.equal(second.title, "Ideas renamed");
  assert.equal(second.createdAt, firstDate.toISOString());
  assert.equal(second.updatedAt, secondDate.toISOString());
  assert.deepEqual(store.listVersions(first.id), [
    { version: 2, createdAt: secondDate.toISOString() },
    { version: 1, createdAt: firstDate.toISOString() },
  ]);
  assert.equal(store.getCanvas(first.id, 1).savedVersion.document.nodes[0].text, "First");
  assert.equal(store.getCanvas(first.id, 2).savedVersion.document.nodes[0].text, "Second");
});

test("stale saves are rejected instead of overwriting a newer version", (t) => {
  const store = new CanvasStore(":memory:", { createId: () => "canvas-1" });
  t.after(() => store.close());
  store.saveCanvas({ title: "Ideas", document: documentWithText("First") });

  assert.throws(
    () => store.saveCanvas({
      id: "canvas-1",
      title: "Ideas",
      expectedVersion: 0,
      document: documentWithText("Stale"),
    }),
    CanvasVersionConflictError,
  );
  assert.equal(store.listVersions("canvas-1").length, 1);
});

test("an explicit canvas ID is preserved for URLs, agents, and persistence", (t) => {
  const store = new CanvasStore(":memory:");
  t.after(() => store.close());

  const canvas = store.saveCanvas({
    id: "canvas-from-url",
    title: "Shared identity",
    document: documentWithText("Same canvas"),
  });

  assert.equal(canvas.id, "canvas-from-url");
  assert.equal(store.getCanvas("canvas-from-url").canvas.id, "canvas-from-url");
});
