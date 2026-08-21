import assert from "node:assert/strict";
import test from "node:test";

import {
  AddTextCommand,
  AgentPreviewPatch,
  CanvasOperationValidationError,
  EditorController,
  insertNode,
  removeNode,
} from "../../dist/src/index.js";

const base = {
  version: 1,
  page: { width: 4096, height: 4096 },
  nodes: [
    { id: "title", type: "text", x: 100, y: 120, text: "Draft", fontSize: 64 },
    {
      id: "ink",
      type: "stroke",
      x: 400,
      y: 500,
      points: [{ x: 0, y: 0 }, { x: 20, y: 30 }],
      width: 18,
      color: "#111827",
    },
  ],
};

test("streams arbitrary operations into a detached preview", () => {
  const patch = new AgentPreviewPatch(base, "run-1");
  patch.applyMessage({
    version: 1,
    runId: "run-1",
    operations: [
      { version: 1, operationId: "op-1", sequence: 1, type: "update", nodeId: "title", changes: { text: "Final", fontSize: 72 } },
      { version: 1, operationId: "op-2", sequence: 2, type: "transform", nodeId: "title", x: 250, y: 300, scale: 1.5 },
      { version: 1, operationId: "op-3", sequence: 3, type: "remove", nodeId: "ink" },
      { version: 1, operationId: "op-4", sequence: 4, type: "add", node: { id: "new-ink", type: "stroke", x: 20, y: 30, points: [{ x: 0, y: 0 }, { x: 5, y: 5 }], width: 8, color: "red" } },
    ],
  });

  assert.deepEqual(base.nodes.map(({ id }) => id), ["title", "ink"]);
  assert.deepEqual(patch.getSnapshot().nodes.map(({ id }) => id), ["title", "new-ink"]);
  assert.deepEqual(patch.getSnapshot().nodes[0], {
    id: "title", type: "text", x: 250, y: 300, scale: 1.5, text: "Final", fontSize: 72,
  });
});

test("accept is one atomic undo and redo entry with node-level values", () => {
  const patch = new AgentPreviewPatch(base, "run-atomic");
  patch.applyOperations([
    { version: 1, operationId: "edit", sequence: 1, type: "update", nodeId: "title", changes: { text: "Accepted" } },
    { version: 1, operationId: "delete", sequence: 2, type: "remove", nodeId: "ink" },
  ]);
  const command = patch.createCommand();
  assert.deepEqual(command.changes.map(({ nodeId }) => nodeId), ["title", "ink"]);
  assert.equal(command.changes[0].before.node.text, "Draft");
  assert.equal(command.changes[0].after.node.text, "Accepted");

  const editor = new EditorController(base);
  editor.execute(command);
  assert.deepEqual(editor.toJSON(), patch.getSnapshot());
  editor.undo();
  assert.deepEqual(editor.toJSON(), base);
  assert.equal(editor.canUndo(), false);
  assert.equal(editor.canRedo(), true);
  editor.redo();
  assert.deepEqual(editor.toJSON(), patch.getSnapshot());
  editor.destroy();
});

test("rejects a whole message before previewing any invalid operation", () => {
  const patch = new AgentPreviewPatch(base, "run-invalid", { maxOperationsPerMessage: 3 });
  const before = patch.getSnapshot();
  assert.throws(() => patch.applyOperations([
    { version: 1, operationId: "valid", sequence: 1, type: "update", nodeId: "title", changes: { text: "Should not appear" } },
    { version: 1, operationId: "invalid", sequence: 1, type: "transform", nodeId: "title", x: Infinity },
  ]), CanvasOperationValidationError);
  assert.deepEqual(patch.getSnapshot(), before);
  assert.equal(patch.operationLength, 0);

  assert.throws(() => patch.applyOperations([
    { version: 1, operationId: "bad-field", sequence: 2, type: "update", nodeId: "ink", changes: { text: "not a stroke field" } },
  ]), /not supported for stroke/);
  assert.throws(() => patch.applyOperations([
    { version: 1, operationId: "extra-node-field", sequence: 2, type: "add", node: { id: "extra", type: "text", x: 0, y: 0, text: "no", opacity: 0.5 } },
  ]), /not a supported field/);
  assert.throws(() => patch.applyOperations([
    { version: 1, operationId: "reuse", sequence: 3, type: "remove", nodeId: "title" },
    { version: 1, operationId: "reuse-2", sequence: 4, type: "add", node: { id: "title", type: "text", x: 0, y: 0, text: "reused" } },
  ]), /unique/);
});

test("stale operations are recoverable and do not discard later operations", () => {
  const patch = new AgentPreviewPatch(base, "run-conflict", {
    revision: 7,
    nodeRevisions: { title: 4, ink: 6 },
  });
  const result = patch.applyOperations([
    { version: 1, operationId: "stale", sequence: 1, type: "update", nodeId: "title", expectedRevision: 3, changes: { text: "stale" } },
    { version: 1, operationId: "fresh", sequence: 2, type: "transform", nodeId: "ink", expectedRevision: 6, x: 700 },
  ]);

  assert.equal(result.conflicts.length, 1);
  assert.deepEqual(result.conflicts[0], {
    operationId: "stale",
    nodeId: "title",
    expectedRevision: 3,
    actualRevision: 4,
    latestNode: base.nodes[0],
  });
  assert.equal(result.document.nodes[0].text, "Draft");
  assert.equal(result.document.nodes[1].x, 700);
});

test("agent accept and undo preserve a user command interleaved before acceptance", () => {
  const patch = new AgentPreviewPatch(base, "run-interleaved");
  patch.applyOperations([
    { version: 1, operationId: "agent-edit", sequence: 1, type: "update", nodeId: "title", changes: { text: "Agent" } },
  ]);
  const editor = new EditorController(base);
  editor.execute(new AddTextCommand({ id: "user-note", x: 900, y: 900, text: "User" }));
  editor.execute(patch.createCommand());
  assert.deepEqual(editor.toJSON().nodes.map(({ id }) => id), ["title", "ink", "user-note"]);
  assert.equal(editor.toJSON().nodes[0].text, "Agent");

  editor.undo();
  assert.deepEqual(editor.toJSON().nodes.map(({ id }) => id), ["title", "ink", "user-note"]);
  assert.equal(editor.toJSON().nodes[0].text, "Draft");
  editor.destroy();
});

test("revisioned previews rebase over unrelated committed user changes", () => {
  const editor = new EditorController(base);
  const runtime = editor.getRuntimeSnapshot();
  const patch = new AgentPreviewPatch(base, "run-rebase", {
    revision: runtime.revision,
    nodeRevisions: runtime.nodeRevisions,
  });
  assert.throws(() => patch.applyOperations([
    { version: 1, operationId: "missing-revision", sequence: 1, type: "update", nodeId: "title", changes: { text: "No" } },
  ]), /expectedRevision/);
  patch.applyOperations([
    { version: 1, operationId: "agent", sequence: 1, type: "update", nodeId: "title", expectedRevision: 0, changes: { text: "Agent" } },
  ]);
  editor.execute(new AddTextCommand({ id: "outside", x: 20, y: 20, text: "Outside" }));
  patch.rebase(editor.getRuntimeSnapshot());
  assert.deepEqual(patch.getSnapshot().nodes.map(({ id }) => id), ["title", "ink", "outside"]);
  assert.equal(patch.getSnapshot().nodes[0].text, "Agent");
  assert.equal(patch.getRevisionSnapshot().revision, 2);
  editor.destroy();
});

test("undo restores removed agent nodes relative to interleaved user insertions", () => {
  const patch = new AgentPreviewPatch(base, "run-remove-order");
  patch.applyOperations([
    { version: 1, operationId: "remove-title", sequence: 1, type: "remove", nodeId: "title" },
  ]);
  const user = { id: "user-first", type: "text", x: 1, y: 1, text: "User" };
  const editor = new EditorController(base);
  editor.execute({
    do: (state) => insertNode(state, user, 0),
    undo: (state) => removeNode(state, user.id),
  });
  editor.execute(patch.createCommand());
  editor.undo();
  assert.deepEqual(editor.toJSON().nodes.map(({ id }) => id), ["user-first", "title", "ink"]);
  editor.destroy();
});
