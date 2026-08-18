import assert from "node:assert/strict";
import test from "node:test";

import {
  AddTextCommand,
  AddStrokeCommand,
  CommandStack,
  EditTextCommand,
  MoveTextCommand,
  MoveObjectCommand,
  ScaleTextCommand,
  ScaleObjectCommand,
  TransformObjectsCommand,
  RemoveTextCommand,
  createDocument,
  createEditorState,
  findTextNode,
  serializeDocument,
} from "../../dist/src/index.js";

const textNode = (id, text, x = 10, y = 20) => ({ id, type: "text", x, y, text });
const stateWith = (...nodes) => createEditorState(createDocument(nodes));

test("add undo restores exact state and redo reapplies the same node ID", () => {
  const initial = stateWith(textNode("text-4", "existing"));
  const stack = new CommandStack(initial);
  const command = new AddTextCommand({ x: 100, y: 200, text: "new" });

  const added = stack.execute(command);
  assert.equal(command.nodeId, "text-5");
  assert.equal(findTextNode(added, "text-5")?.text, "new");
  assert.equal(stack.canUndo(), true);

  assert.deepEqual(stack.undo(), initial);
  assert.equal(stack.canRedo(), true);
  assert.deepEqual(stack.redo(), added);
  assert.equal(command.nodeId, "text-5");
});

test("styled wrapped text is preserved through add, edit, undo, and redo", () => {
  const stack = new CommandStack(stateWith());
  stack.execute(new AddTextCommand({
    x: 100,
    y: 200,
    text: "First response",
    fontFamily: "handwritten",
    fontSize: 48,
    maxWidth: 320,
  }));
  const added = stack.state.document.nodes[0];
  assert.deepEqual(added, {
    id: "text-1",
    type: "text",
    x: 100,
    y: 200,
    text: "First response",
    fontFamily: "handwritten",
    fontSize: 48,
    maxWidth: 320,
  });

  stack.execute(new EditTextCommand("text-1", {
    text: "Edited\nresponse",
    fontSize: 56,
    maxWidth: undefined,
  }));
  assert.equal(stack.state.document.nodes[0].maxWidth, undefined);
  assert.equal(stack.state.document.nodes[0].fontSize, 56);
  stack.undo();
  assert.deepEqual(stack.state.document.nodes[0], added);
  stack.redo();
  assert.equal(stack.state.document.nodes[0].text, "Edited\nresponse");
});

test("stroke add, move, and scale share reversible object commands", () => {
  const stack = new CommandStack(stateWith());
  const add = new AddStrokeCommand({
    x: 100,
    y: 200,
    points: [{ x: 0, y: 0 }, { x: 40, y: 20 }],
  });
  stack.execute(add);
  assert.equal(add.nodeId, "stroke-1");
  assert.equal(stack.state.document.nodes[0].type, "stroke");

  stack.execute(new MoveObjectCommand("stroke-1", 300, 400));
  stack.execute(new ScaleObjectCommand("stroke-1", 2));
  assert.deepEqual(stack.state.document.nodes[0], {
    id: "stroke-1",
    type: "stroke",
    x: 300,
    y: 400,
    points: [{ x: 0, y: 0 }, { x: 40, y: 20 }],
    width: 18,
    color: "#111827",
    scale: 2,
  });
  stack.undo();
  assert.equal(stack.state.document.nodes[0].scale, undefined);
  stack.undo();
  assert.equal(stack.state.document.nodes[0].x, 100);
});

test("multi-object transforms move and scale a group as one history entry", () => {
  const initial = stateWith(
    textNode("a", "Alpha", 100, 200),
    { id: "line", type: "stroke", x: 300, y: 400, points: [{ x: 0, y: 0 }], width: 18, color: "#111827" },
  );
  const stack = new CommandStack(initial);
  stack.execute(new TransformObjectsCommand([
    { id: "a", x: 150, y: 250, scale: 1.5 },
    { id: "line", x: 350, y: 450, scale: 1.5 },
  ]));

  assert.deepEqual(stack.state.document.nodes.map(({ x, y, scale }) => ({ x, y, scale })), [
    { x: 150, y: 250, scale: 1.5 },
    { x: 350, y: 450, scale: 1.5 },
  ]);
  assert.deepEqual(stack.undo(), initial);
  assert.deepEqual(stack.redo().document.nodes.map(({ x, y, scale }) => ({ x, y, scale })), [
    { x: 150, y: 250, scale: 1.5 },
    { x: 350, y: 450, scale: 1.5 },
  ]);
});

test("edit undo restores exact node data and redo reapplies all changes", () => {
  const initial = stateWith(textNode("a", "before", 1, 2));
  const stack = new CommandStack(initial);
  const edited = stack.execute(new EditTextCommand("a", { text: "after", x: 50, y: 60 }));

  assert.deepEqual(findTextNode(edited, "a"), textNode("a", "after", 50, 60));
  assert.deepEqual(stack.undo(), initial);
  assert.deepEqual(stack.redo(), edited);
});

test("move is one reversible command and preserves text", () => {
  const initial = stateWith(textNode("a", "stationary words", 1, 2));
  const stack = new CommandStack(initial);

  const moved = stack.execute(new MoveTextCommand("a", 50, 60));
  assert.deepEqual(findTextNode(moved, "a"), textNode("a", "stationary words", 50, 60));
  assert.deepEqual(stack.undo(), initial);
  assert.deepEqual(stack.redo(), moved);
});

test("scale is one reversible command and preserves position and text", () => {
  const initial = stateWith(textNode("a", "resize me", 1, 2));
  const stack = new CommandStack(initial);

  const scaled = stack.execute(new ScaleTextCommand("a", 2.5));
  assert.deepEqual(findTextNode(scaled, "a"), {
    ...textNode("a", "resize me", 1, 2),
    scale: 2.5,
  });
  assert.deepEqual(stack.undo(), initial);
  assert.deepEqual(stack.redo(), scaled);
});

test("remove undo restores exact node and list position; redo removes it again", () => {
  const initial = stateWith(
    textNode("a", "first"),
    textNode("b", "clear me"),
    textNode("c", "last"),
  );
  const stack = new CommandStack(initial);
  const removed = stack.execute(new RemoveTextCommand("b"));

  assert.deepEqual(removed.document.nodes.map(({ id }) => id), ["a", "c"]);
  assert.deepEqual(stack.undo(), initial);
  assert.deepEqual(stack.redo(), removed);
});

test("empty new text and other no-op commands are not recorded", () => {
  const initial = stateWith(textNode("a", "same"));
  const stack = new CommandStack(initial);

  assert.equal(stack.execute(new AddTextCommand({ x: 0, y: 0, text: "" })), initial);
  assert.equal(stack.execute(new EditTextCommand("a", { text: "same" })), initial);
  assert.equal(stack.execute(new MoveTextCommand("a", 10, 20)), initial);
  assert.equal(stack.execute(new MoveTextCommand("missing", 10, 20)), initial);
  assert.equal(stack.execute(new EditTextCommand("missing", { text: "value" })), initial);
  assert.equal(stack.execute(new RemoveTextCommand("missing")), initial);
  assert.equal(stack.canUndo(), false);
});

test("empty edits are no-ops; clearing is represented by a remove command", () => {
  const initial = stateWith(textNode("a", "clear me"));
  const stack = new CommandStack(initial);

  assert.equal(stack.execute(new EditTextCommand("a", { text: "" })), initial);
  assert.equal(findTextNode(stack.execute(new RemoveTextCommand("a")), "a"), undefined);
  assert.deepEqual(stack.undo(), initial);
});

test("a new real command invalidates redo history", () => {
  const stack = new CommandStack(stateWith(textNode("a", "A")));
  stack.execute(new EditTextCommand("a", { text: "B" }));
  stack.undo();
  assert.equal(stack.canRedo(), true);

  stack.execute(new AddTextCommand({ x: 30, y: 40, text: "C" }));
  assert.equal(stack.canRedo(), false);
  assert.equal(stack.redo(), stack.state);
});

test("a no-op command does not invalidate redo history", () => {
  const stack = new CommandStack(stateWith(textNode("a", "A")));
  stack.execute(new EditTextCommand("a", { text: "B" }));
  stack.undo();
  stack.execute(new RemoveTextCommand("missing"));
  assert.equal(stack.canRedo(), true);
});

test("clear removes history without changing state", () => {
  const stack = new CommandStack(stateWith());
  const current = stack.execute(new AddTextCommand({ x: 1, y: 2, text: "A" }));
  stack.clear();
  assert.equal(stack.state, current);
  assert.equal(stack.canUndo(), false);
  assert.equal(stack.canRedo(), false);
});

test("serialized documents contain no command history", () => {
  const stack = new CommandStack(stateWith());
  stack.execute(new AddTextCommand({ x: 1, y: 2, text: "A" }));
  const serialized = serializeDocument(stack.state.document);
  assert.equal(serialized.includes("undo"), false);
  assert.equal(serialized.includes("redo"), false);
  assert.deepEqual(Object.keys(JSON.parse(serialized)).sort(), ["nodes", "page", "version"]);
});
