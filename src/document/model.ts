export * from "./nodes/canvas-node.js";
export * from "./nodes/stroke-node.js";
export * from "./nodes/text-node.js";

import {
  DocumentValidationError,
  type CanvasNodeDefinition,
  type ObjectNodeChanges,
  fail,
  isRecord,
  validateCoordinate,
  validateScale,
} from "./nodes/canvas-node.js";
import {
  type StrokeNode,
  strokeNodeDefinition,
} from "./nodes/stroke-node.js";
import {
  TEXT_NODE_STYLE_KEYS,
  type TextNode,
  type TextNodeChanges,
  textNodeDefinition,
} from "./nodes/text-node.js";

export const CANVAS_TEXT_DOCUMENT_VERSION = 1 as const;
export const PAGE_WIDTH = 4096 as const;
export const PAGE_HEIGHT = 4096 as const;

export interface CanvasPage {
  readonly width: typeof PAGE_WIDTH;
  readonly height: typeof PAGE_HEIGHT;
}

export type CanvasNode = TextNode | StrokeNode;

export interface CanvasTextDocument {
  readonly version: typeof CANVAS_TEXT_DOCUMENT_VERSION;
  readonly page: CanvasPage;
  readonly nodes: readonly CanvasNode[];
}

/** Runtime editor data. Command history deliberately lives outside this type. */
export interface EditorState {
  readonly document: CanvasTextDocument;
  /** Monotonic runtime-only revision. It is deliberately absent from document JSON. */
  readonly revision: number;
  /** Runtime-only revisions, including tombstones for nodes removed this runtime. */
  readonly nodeRevisions: ReadonlyMap<string, number>;
}

export interface RuntimeDocumentSnapshot {
  readonly document: Readonly<CanvasTextDocument>;
  readonly revision: number;
  readonly nodeRevisions: Readonly<Record<string, number>>;
}

export function createDocument(nodes: readonly CanvasNode[] = []): CanvasTextDocument {
  const document: CanvasTextDocument = {
    version: CANVAS_TEXT_DOCUMENT_VERSION,
    page: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    nodes: nodes.map(copyCanvasNode),
  };
  validateDocument(document);
  return document;
}

export function createEditorState(document: CanvasTextDocument = createDocument()): EditorState {
  validateDocument(document);
  return updateEditorRuntimeState(
    { document } as EditorState,
    document,
    0,
    new Map(document.nodes.map((node) => [node.id, 0])),
  );
}

/** Internal-state constructor that keeps revisions invisible to JSON/object enumeration. */
export function updateEditorRuntimeState(
  state: EditorState,
  document: CanvasTextDocument,
  revision: number,
  nodeRevisions: ReadonlyMap<string, number>,
): EditorState {
  const next = { ...state, document } as EditorState;
  Object.defineProperties(next, {
    revision: { value: revision, enumerable: false, configurable: false },
    nodeRevisions: { value: new Map(nodeRevisions), enumerable: false, configurable: false },
  });
  return next;
}

export function runtimeSnapshot(state: EditorState): RuntimeDocumentSnapshot {
  return {
    document: copyDocument(state.document),
    revision: state.revision,
    nodeRevisions: Object.freeze(Object.fromEntries(state.nodeRevisions)),
  };
}

export function copyDocument(document: Readonly<CanvasTextDocument>): CanvasTextDocument {
  return {
    ...document,
    page: { ...document.page },
    nodes: document.nodes.map(copyCanvasNode),
  };
}

/** The single place where a new node list advances the runtime revisions. */
export function withUpdatedNodes(state: EditorState, nodes: readonly CanvasNode[]): EditorState {
  const document: CanvasTextDocument = { ...state.document, nodes: [...nodes] };
  validateDocument(document);
  if (documentsEqual(state.document, document)) return state;
  const revision = state.revision + 1;
  const previousById = new Map(state.document.nodes.map((node) => [node.id, node]));
  const nodeRevisions = new Map(state.nodeRevisions);
  const currentIds = new Set(document.nodes.map((node) => node.id));
  for (const previous of state.document.nodes) {
    if (!currentIds.has(previous.id)) nodeRevisions.set(previous.id, revision);
  }
  for (const node of document.nodes) {
    nodeRevisions.set(
      node.id,
      canvasNodesEqual(previousById.get(node.id), node)
        ? state.nodeRevisions.get(node.id) ?? 0
        : revision,
    );
  }
  return updateEditorRuntimeState(state, document, revision, nodeRevisions);
}

/** Validates unknown input and retains extra properties for lossless round-tripping. */
export function validateDocument(value: unknown): asserts value is CanvasTextDocument {
  if (!isRecord(value)) {
    fail("document", "must be an object");
  }
  if (value.version !== CANVAS_TEXT_DOCUMENT_VERSION) {
    fail("document.version", `unsupported version ${String(value.version)}`);
  }
  if (!isRecord(value.page)) {
    fail("document.page", "must be an object");
  }
  if (value.page.width !== PAGE_WIDTH || value.page.height !== PAGE_HEIGHT) {
    fail("document.page", `dimensions must be exactly ${PAGE_WIDTH} x ${PAGE_HEIGHT}`);
  }
  if (!Array.isArray(value.nodes)) {
    fail("document.nodes", "must be an array");
  }

  const ids = new Set<string>();
  for (let index = 0; index < value.nodes.length; index += 1) {
    const node = value.nodes[index];
    const path = `document.nodes[${index}]`;
    if (!isRecord(node)) {
      fail(path, "must be an object");
    }
    if (node.type !== "text" && node.type !== "stroke") {
      fail(`${path}.type`, `unknown node type ${String(node.type)}`);
    }
    if (typeof node.id !== "string" || node.id.length === 0) {
      fail(`${path}.id`, "must be a non-empty string");
    }
    if (ids.has(node.id)) {
      fail(`${path}.id`, `duplicate ID ${JSON.stringify(node.id)}`);
    }
    ids.add(node.id);
    validateCoordinate(node.x, "x", PAGE_WIDTH, path);
    validateCoordinate(node.y, "y", PAGE_HEIGHT, path);
    validateScale(node.scale, path);

    NODE_DEFINITIONS[node.type].validate(node, path);
  }
}

export function deserializeDocument(json: string): CanvasTextDocument {
  const value: unknown = JSON.parse(json);
  validateDocument(value);
  return value;
}

export function serializeDocument(document: CanvasTextDocument): string {
  validateDocument(document);
  return JSON.stringify(document);
}

/** Returns a deterministic unused ID for a node type. */
export function generateNodeId(document: CanvasTextDocument, type: CanvasNode["type"]): string {
  let largest = 0n;
  const pattern = new RegExp(`^${type}-(\\d+)$`);
  for (const { id } of document.nodes) {
    const suffix = pattern.exec(id)?.[1];
    if (suffix !== undefined) {
      const numericSuffix = BigInt(suffix);
      if (numericSuffix > largest) {
        largest = numericSuffix;
      }
    }
  }
  return `${type}-${largest + 1n}`;
}

export function findNode(state: EditorState, id: string): CanvasNode | undefined {
  return state.document.nodes[findNodeIndex(state, id)];
}

export function indexOfNode(nodes: readonly CanvasNode[], id: string): number {
  return nodes.findIndex((node) => node.id === id);
}

export function addNode(state: EditorState, node: CanvasNode): EditorState {
  if (isEmptyNode(node)) {
    return state;
  }
  if (findNode(state, node.id) !== undefined) {
    throw new DocumentValidationError("node.id", `duplicate ID ${JSON.stringify(node.id)}`);
  }
  validateNode(node);
  return mutateNodes(state, (nodes) => nodes.push(copyCanvasNode(node)));
}

export function insertNode(state: EditorState, node: CanvasNode, index: number): EditorState {
  if (isEmptyNode(node)) {
    return state;
  }
  if (!Number.isInteger(index) || index < 0 || index > state.document.nodes.length) {
    throw new RangeError("index must be an integer within the node list");
  }
  if (findNode(state, node.id) !== undefined) {
    throw new DocumentValidationError("node.id", `duplicate ID ${JSON.stringify(node.id)}`);
  }
  validateNode(node);
  return mutateNodes(state, (nodes) => nodes.splice(index, 0, copyCanvasNode(node)));
}

export function editNode(
  state: EditorState,
  id: string,
  changes: ObjectNodeChanges | TextNodeChanges,
): EditorState {
  const index = findNodeIndex(state, id);
  const previous = state.document.nodes[index];
  if (previous === undefined || "text" in changes && changes.text === "") {
    return state;
  }
  if ("text" in changes && previous.type !== "text") {
    return state;
  }
  const updatedValue = { ...previous, ...changes } as Record<string, unknown>;
  if ("scale" in changes && changes.scale === undefined) {
    delete updatedValue.scale;
  }
  for (const key of TEXT_NODE_STYLE_KEYS) {
    if (key in changes && (changes as TextNodeChanges)[key] === undefined) {
      delete updatedValue[key];
    }
  }
  const updated = updatedValue as unknown as CanvasNode;
  validateNode(updated);
  if (canvasNodesEqual(previous, updated)) {
    return state;
  }
  return mutateNodes(state, (nodes) => {
    nodes[index] = copyCanvasNode(updated);
  });
}

export function removeNode(state: EditorState, id: string): EditorState {
  const index = findNodeIndex(state, id);
  if (index < 0) {
    return state;
  }
  return mutateNodes(state, (nodes) => nodes.splice(index, 1));
}

const textNodes = createNodeOperations<TextNode>("text");
const strokeNodes = createNodeOperations<StrokeNode>("stroke");

export const generateTextNodeId = textNodes.generateId;
export const findTextNode = textNodes.find;
export const addTextNode = textNodes.add;
export const insertTextNode = textNodes.insert;
export const editTextNode = (state: EditorState, id: string, changes: TextNodeChanges): EditorState =>
  textNodes.find(state, id) === undefined ? state : editNode(state, id, changes);
export const removeTextNode = textNodes.remove;

export const generateStrokeNodeId = strokeNodes.generateId;
export const findStrokeNode = strokeNodes.find;
export const addStrokeNode = strokeNodes.add;
export const insertStrokeNode = strokeNodes.insert;
export const removeStrokeNode = strokeNodes.remove;

export function documentsEqual(a: CanvasTextDocument, b: CanvasTextDocument): boolean {
  if (
    a.version !== b.version || a.page.width !== b.page.width || a.page.height !== b.page.height ||
    a.nodes.length !== b.nodes.length
  ) {
    return false;
  }
  return a.nodes.every((node, index) => canvasNodesEqual(node, b.nodes[index]));
}

export function editorStatesEqual(a: EditorState, b: EditorState): boolean {
  return documentsEqual(a.document, b.document);
}

function findNodeIndex(state: EditorState, id: string): number {
  return indexOfNode(state.document.nodes, id);
}

function createNodeOperations<TNode extends CanvasNode>(type: TNode["type"]) {
  const find = (state: EditorState, id: string): TNode | undefined => {
    const node = findNode(state, id);
    return node?.type === type ? node as TNode : undefined;
  };
  return {
    generateId: (document: CanvasTextDocument): string => generateNodeId(document, type),
    find,
    add: (state: EditorState, node: TNode): EditorState => addNode(state, node),
    insert: (state: EditorState, node: TNode, index: number): EditorState =>
      insertNode(state, node, index),
    remove: (state: EditorState, id: string): EditorState =>
      find(state, id) === undefined ? state : removeNode(state, id),
  };
}

function mutateNodes(state: EditorState, mutate: (nodes: CanvasNode[]) => void): EditorState {
  const nodes = state.document.nodes.map(copyCanvasNode);
  mutate(nodes);
  return withUpdatedNodes(state, nodes);
}

function validateNode(node: CanvasNode): void {
  validateDocument({
    version: CANVAS_TEXT_DOCUMENT_VERSION,
    page: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    nodes: [node],
  });
}

export function copyCanvasNode(node: CanvasNode): CanvasNode {
  return node.type === "text"
    ? textNodeDefinition.copy(node)
    : strokeNodeDefinition.copy(node);
}

export function canvasNodesEqual(
  a: Readonly<CanvasNode> | undefined,
  b: Readonly<CanvasNode> | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (
    a.id !== b.id || a.type !== b.type || a.x !== b.x || a.y !== b.y ||
    (a.scale ?? 1) !== (b.scale ?? 1)
  ) {
    return false;
  }
  return a.type === b.type && nodeDefinitionFor(a).equals(a, b as typeof a);
}

const NODE_DEFINITIONS = {
  text: textNodeDefinition,
  stroke: strokeNodeDefinition,
};

function nodeDefinitionFor<TNode extends CanvasNode>(node: TNode): CanvasNodeDefinition<TNode> {
  return NODE_DEFINITIONS[node.type] as unknown as CanvasNodeDefinition<TNode>;
}

function isEmptyNode(node: CanvasNode): boolean {
  return nodeDefinitionFor(node).isEmpty(node);
}
