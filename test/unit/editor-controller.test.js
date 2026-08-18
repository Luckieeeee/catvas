import assert from "node:assert/strict";
import test from "node:test";

import {
  AddTextCommand,
  DocumentValidationError,
  EditorController,
  EditorDestroyedError,
  TextCanvasEditor,
  createDocument,
} from "../../dist/src/index.js";

const textNode = (id, text, x = 10, y = 20) => ({ id, type: "text", x, y, text });

test("the public constructor alias works without browser globals", () => {
  const editor = new TextCanvasEditor();
  assert.deepEqual(editor.toJSON(), createDocument());
});

test("a create session commits one add command and can be undone in one step", () => {
  const editor = new EditorController();
  assert.deepEqual(editor.beginCreate(100, 200), {
    kind: "create",
    x: 100,
    y: 200,
    text: "",
  });

  editor.commitEdit("hello");
  assert.equal(editor.toJSON().nodes[0]?.text, "hello");
  assert.equal(editor.canUndo(), true);

  editor.undo();
  assert.equal(editor.toJSON().nodes.length, 0);
  assert.equal(editor.canUndo(), false);
});

test("styled create and edit sessions retain multiline presentation fields", () => {
  const editor = new EditorController();
  const style = { fontFamily: "handwritten", fontSize: 48, maxWidth: 300 };
  assert.deepEqual(editor.beginCreate(100, 200, style), {
    kind: "create",
    x: 100,
    y: 200,
    text: "",
    ...style,
  });
  editor.commitEdit("A response that wraps");
  assert.deepEqual(editor.toJSON().nodes[0], {
    id: "text-1",
    type: "text",
    x: 100,
    y: 200,
    text: "A response that wraps",
    ...style,
  });
  assert.deepEqual(editor.beginEdit("text-1"), {
    kind: "edit",
    id: "text-1",
    x: 100,
    y: 200,
    text: "A response that wraps",
    ...style,
  });
});

test("editing captures initial UI values and commits one edit or remove", () => {
  const editor = new EditorController(createDocument([textNode("a", "before", 4, 5)]));
  assert.deepEqual(editor.beginEdit("a"), {
    kind: "edit",
    id: "a",
    x: 4,
    y: 5,
    text: "before",
  });
  editor.commitEdit("after");
  assert.deepEqual(editor.toJSON().nodes[0], textNode("a", "after", 4, 5));
  editor.undo();
  assert.deepEqual(editor.toJSON().nodes[0], textNode("a", "before", 4, 5));

  editor.beginEdit("a");
  editor.commitEdit("");
  assert.equal(editor.toJSON().nodes.length, 0);
  editor.undo();
  assert.deepEqual(editor.toJSON().nodes[0], textNode("a", "before", 4, 5));
});

test("cancelled, empty-create, and unchanged sessions do not change history", () => {
  const original = createDocument([textNode("a", "same")]);
  const editor = new EditorController(original);

  editor.beginCreate(1, 2);
  editor.commitEdit("");
  editor.beginEdit("a");
  editor.commitEdit("same");
  editor.beginEdit("a");
  editor.cancelEdit();

  assert.deepEqual(editor.toJSON(), original);
  assert.equal(editor.canUndo(), false);
});

test("starting a session cancels the previous uncommitted session", () => {
  const editor = new EditorController(createDocument([textNode("a", "A")]));
  const events = [];
  editor.subscribe((event) => {
    if (event.type === "edit-session-change") {
      events.push(`${event.reason}:${event.session.kind}`);
    }
  });

  editor.beginCreate(1, 2);
  editor.beginEdit("a");
  assert.deepEqual(events, ["begin:create", "cancel:create", "begin:edit"]);
});

test("load validates and clones before atomically replacing state", () => {
  const original = createDocument([textNode("a", "old")]);
  const editor = new EditorController(original);
  editor.execute(new AddTextCommand({ x: 30, y: 40, text: "history" }));
  editor.beginEdit("a");

  assert.throws(
    () => editor.loadJSON({ ...createDocument(), version: 2 }),
    DocumentValidationError,
  );
  assert.equal(editor.toJSON().nodes.length, 2);
  // Failed loads do not cancel the active session.
  editor.commitEdit("still active");
  assert.equal(editor.toJSON().nodes[0]?.text, "still active");

  const replacement = createDocument([textNode("b", "new")]);
  editor.loadJSON(replacement);
  replacement.nodes[0].text = "external mutation";
  assert.equal(editor.toJSON().nodes[0]?.text, "new");
  assert.equal(editor.canUndo(), false);
  assert.throws(() => editor.commitEdit("none"), /no active edit session/i);
});

test("events are ordered, structured, and isolated from subscriber failures", () => {
  const editor = new EditorController(createDocument([textNode("a", "old")]));
  const events = [];
  editor.subscribe(() => {
    throw new Error("subscriber failure");
  });
  editor.subscribe((event) => {
    events.push(
      event.type === "edit-session-change"
        ? `${event.type}:${event.reason}`
        : event.type,
    );
  });

  editor.beginEdit("a");
  editor.commitEdit("new");
  editor.undo();
  editor.redo();
  editor.beginCreate(1, 2);
  editor.loadJSON(createDocument());

  assert.deepEqual(events, [
    "edit-session-change:begin",
    "command-execution",
    "edit-session-change:commit",
    "undo",
    "redo",
    "edit-session-change:begin",
    "document-load",
    "edit-session-change:cancel",
  ]);
  assert.deepEqual(editor.toJSON(), createDocument());
});

test("reentrant subscriber mutations are queued behind the current event", () => {
  const editor = new EditorController();
  const calls = [];
  editor.subscribe((event) => {
    calls.push(`first:${event.type}`);
    if (event.type === "command-execution" && event.snapshot.nodes.length === 1) {
      editor.execute(new AddTextCommand({ x: 2, y: 2, text: "second" }));
    }
  });
  editor.subscribe((event) => calls.push(`second:${event.type}`));

  editor.execute(new AddTextCommand({ x: 1, y: 1, text: "first" }));
  assert.deepEqual(calls, [
    "first:command-execution",
    "second:command-execution",
    "first:command-execution",
    "second:command-execution",
  ]);
});

test("unsubscribe is idempotent and stops future delivery", () => {
  const editor = new EditorController();
  let calls = 0;
  const unsubscribe = editor.subscribe(() => {
    calls += 1;
  });
  editor.beginCreate(1, 2);
  unsubscribe();
  unsubscribe();
  editor.cancelEdit();
  assert.equal(calls, 1);
});

test("snapshots and serialization results cannot mutate internal state", () => {
  const editor = new EditorController(createDocument([textNode("a", "safe")]));
  const snapshot = editor.getSnapshot();
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.nodes), true);
  assert.equal(Object.isFrozen(snapshot.nodes[0]), true);
  assert.throws(() => {
    snapshot.nodes[0].text = "mutated";
  }, TypeError);

  const json = editor.toJSON();
  json.nodes[0].text = "detached";
  assert.equal(editor.toJSON().nodes[0]?.text, "safe");
});

test("destroy is idempotent, drops subscribers, and rejects later mutations", () => {
  const editor = new EditorController();
  let calls = 0;
  editor.subscribe(() => {
    calls += 1;
  });
  editor.destroy();
  editor.destroy();

  for (const mutate of [
    () => editor.loadJSON(createDocument()),
    () => editor.beginCreate(1, 2),
    () => editor.commitEdit("text"),
    () => editor.cancelEdit(),
    () => editor.execute(new AddTextCommand({ x: 1, y: 2, text: "text" })),
    () => editor.undo(),
    () => editor.redo(),
  ]) {
    assert.throws(mutate, EditorDestroyedError);
  }
  assert.equal(calls, 0);
});
