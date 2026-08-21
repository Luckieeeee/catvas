import assert from "node:assert/strict";
import test from "node:test";

import {
  CANVAS_TEXT_DOCUMENT_VERSION,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  DocumentValidationError,
  addTextNode,
  createDocument,
  createEditorState,
  deserializeDocument,
  editTextNode,
  findTextNode,
  generateTextNodeId,
  generateStrokeNodeId,
  insertTextNode,
  removeTextNode,
  serializeDocument,
  validateDocument,
} from "../../dist/src/index.js";

const node = (overrides = {}) => ({
  id: "text-1",
  type: "text",
  x: 10,
  y: 20,
  text: "hello",
  ...overrides,
});

test("stroke nodes validate and round-trip alongside text nodes", () => {
  const stroke = {
    id: "stroke-1",
    type: "stroke",
    x: 100,
    y: 200,
    points: [{ x: 0, y: 0 }, { x: 20, y: -10, pressure: 0.5 }],
    width: 18,
    color: "#111827",
  };
  const document = createDocument([node(), stroke]);
  assert.deepEqual(deserializeDocument(serializeDocument(document)), document);
  assert.equal(generateStrokeNodeId(document), "stroke-2");

  for (const invalid of [
    { ...stroke, points: [] },
    { ...stroke, points: [{ x: Number.NaN, y: 0 }] },
    { ...stroke, width: 0 },
    { ...stroke, color: "" },
  ]) {
    assert.throws(() => createDocument([invalid]), DocumentValidationError);
  }
});

test("valid documents round-trip without data loss", () => {
  const document = {
    ...createDocument([node()]),
    extensionData: { preserved: true },
  };
  const json = serializeDocument(document);
  assert.deepEqual(deserializeDocument(json), document);
  assert.doesNotThrow(() => createEditorState(document));
});

test("the document uses the current version and fixed page dimensions", () => {
  const document = createDocument();
  assert.equal(document.version, CANVAS_TEXT_DOCUMENT_VERSION);
  assert.deepEqual(document.page, { width: PAGE_WIDTH, height: PAGE_HEIGHT });
});

test("unsupported versions are rejected", () => {
  assert.throws(
    () => validateDocument({ ...createDocument(), version: 2 }),
    (error) => error instanceof DocumentValidationError && error.path === "document.version",
  );
});

test("invalid page dimensions are rejected", () => {
  for (const page of [
    { width: 1024, height: PAGE_HEIGHT },
    { width: PAGE_WIDTH, height: Number.NaN },
  ]) {
    assert.throws(() => validateDocument({ ...createDocument(), page }), DocumentValidationError);
  }
});

test("invalid and non-finite coordinates are rejected", () => {
  for (const x of [Number.NaN, Number.POSITIVE_INFINITY, -1, PAGE_WIDTH + 1, "10"]) {
    assert.throws(
      () => validateDocument({ ...createDocument(), nodes: [node({ x })] }),
      DocumentValidationError,
    );
  }
  for (const y of [Number.NEGATIVE_INFINITY, -0.01, PAGE_HEIGHT + 0.01]) {
    assert.throws(
      () => validateDocument({ ...createDocument(), nodes: [node({ y })] }),
      DocumentValidationError,
    );
  }
});

test("text scale is optional for older documents and validated when present", () => {
  assert.doesNotThrow(() => validateDocument(createDocument([node()])));
  assert.equal(createDocument([node({ scale: 2 })]).nodes[0].scale, 2);
  for (const scale of [0, 0.1, 9, Number.NaN, Number.POSITIVE_INFINITY, "2"]) {
    assert.throws(
      () => validateDocument({ ...createDocument(), nodes: [node({ scale })] }),
      DocumentValidationError,
    );
  }
});

test("optional text style fields validate and round-trip without a version change", () => {
  const styled = node({
    text: "A wrapped handwritten response",
    fontFamily: "handwritten",
    fontSize: 48,
    maxWidth: 320,
  });
  const document = createDocument([styled]);
  assert.equal(document.version, 1);
  assert.deepEqual(deserializeDocument(serializeDocument(document)).nodes[0], styled);

  for (const changes of [
    { fontFamily: "serif" },
    { fontSize: 0 },
    { fontSize: Number.NaN },
    { maxWidth: -1 },
    { maxWidth: Number.POSITIVE_INFINITY },
  ]) {
    assert.throws(
      () => validateDocument({ ...createDocument(), nodes: [node(changes)] }),
      DocumentValidationError,
    );
  }
});

test("duplicate IDs are rejected", () => {
  assert.throws(
    () => validateDocument({
      ...createDocument(),
      nodes: [node(), node({ x: 30, text: "world" })],
    }),
    /duplicate ID/,
  );
});

test("unknown node types and invalid text values are rejected", () => {
  assert.throws(
    () => validateDocument({ ...createDocument(), nodes: [node({ type: "image" })] }),
    /unknown node type/,
  );
  for (const text of ["", null, 123]) {
    assert.throws(
      () => validateDocument({ ...createDocument(), nodes: [node({ text })] }),
      DocumentValidationError,
    );
  }
});

test("ID generation is deterministic and avoids existing IDs", () => {
  const document = createDocument([
    node({ id: "custom" }),
    node({ id: "text-2", text: "two" }),
    node({ id: "text-7", text: "seven" }),
  ]);
  assert.equal(generateTextNodeId(document), "text-8");
  assert.equal(generateTextNodeId(document), "text-8");
});

test("text node mutations preserve ordering and previous state", () => {
  const first = node();
  const second = node({ id: "text-2", text: "second" });
  const initial = createEditorState(createDocument([first]));
  const added = addTextNode(initial, second);
  const inserted = insertTextNode(added, node({ id: "text-3", text: "inserted" }), 1);
  const edited = editTextNode(inserted, "text-2", { x: 30, text: "updated" });
  const removed = removeTextNode(edited, "text-3");

  assert.deepEqual(initial.document.nodes, [first]);
  assert.deepEqual(added.document.nodes.map(({ id }) => id), ["text-1", "text-2"]);
  assert.deepEqual(inserted.document.nodes.map(({ id }) => id), [
    "text-1",
    "text-3",
    "text-2",
  ]);
  assert.deepEqual(findTextNode(edited, "text-2"), {
    ...second,
    x: 30,
    text: "updated",
  });
  assert.deepEqual(removed.document.nodes.map(({ id }) => id), ["text-1", "text-2"]);
});

test("text node mutation no-ops preserve state identity", () => {
  const state = createEditorState(createDocument([node()]));

  assert.equal(addTextNode(state, node({ id: "empty", text: "" })), state);
  assert.equal(editTextNode(state, "missing", { text: "updated" }), state);
  assert.equal(editTextNode(state, "text-1", { text: "hello" }), state);
  assert.equal(removeTextNode(state, "missing"), state);
});

test("runtime document and node revisions advance without being serialized", () => {
  const initial = createEditorState(createDocument([node({ id: "runtime", text: "one" })]));
  const edited = editTextNode(initial, "runtime", { text: "two" });
  assert.equal(initial.revision, 0);
  assert.equal(edited.revision, 1);
  assert.equal(edited.nodeRevisions.get("runtime"), 1);
  assert.equal(JSON.stringify(edited).includes("nodeRevisions"), false);
  assert.equal(serializeDocument(edited.document).includes("revision"), false);
});

test("text node mutations retain current error behavior", () => {
  const state = createEditorState(createDocument([node()]));

  assert.throws(() => addTextNode(state, node()), /duplicate ID/);
  assert.throws(() => insertTextNode(state, node({ id: "text-2" }), 2), RangeError);
});
