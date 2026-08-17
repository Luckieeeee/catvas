export const CANVAS_TEXT_DOCUMENT_VERSION = 1 as const;
export const PAGE_WIDTH = 4096 as const;
export const PAGE_HEIGHT = 4096 as const;

export interface CanvasPage {
  readonly width: typeof PAGE_WIDTH;
  readonly height: typeof PAGE_HEIGHT;
}

export interface TextNode {
  readonly id: string;
  readonly type: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
  /** Uniform text scale. Omitted values are treated as 1 for older documents. */
  readonly scale?: number;
}

export interface CanvasTextDocument {
  readonly version: typeof CANVAS_TEXT_DOCUMENT_VERSION;
  readonly page: CanvasPage;
  readonly nodes: readonly TextNode[];
}

/** Runtime editor data. Command history deliberately lives outside this type. */
export interface EditorState {
  readonly document: CanvasTextDocument;
}

export interface NewTextNode {
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly scale?: number;
}

export type TextNodeChanges = Partial<Pick<TextNode, "x" | "y" | "text">> & {
  /** `undefined` removes a stored scale and restores the default value of 1. */
  readonly scale?: number | undefined;
};

export const MIN_TEXT_SCALE = 0.25;
export const MAX_TEXT_SCALE = 8;

export class DocumentValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "DocumentValidationError";
    this.path = path;
  }
}

export function createDocument(nodes: readonly TextNode[] = []): CanvasTextDocument {
  const document: CanvasTextDocument = {
    version: CANVAS_TEXT_DOCUMENT_VERSION,
    page: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    nodes: nodes.map(copyTextNode),
  };
  validateDocument(document);
  return document;
}

export function createEditorState(document: CanvasTextDocument = createDocument()): EditorState {
  validateDocument(document);
  return { document };
}

/**
 * Validates unknown input and returns it narrowed to the current document type.
 * Extra properties are retained so a valid document can round-trip losslessly.
 */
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
    if (node.type !== "text") {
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
    if (typeof node.text !== "string" || node.text.length === 0) {
      fail(`${path}.text`, "must be a non-empty string");
    }
    if (node.scale !== undefined) {
      if (typeof node.scale !== "number" || !Number.isFinite(node.scale)) {
        fail(`${path}.scale`, "must be a finite number");
      }
      if (node.scale < MIN_TEXT_SCALE || node.scale > MAX_TEXT_SCALE) {
        fail(`${path}.scale`, `must be between ${MIN_TEXT_SCALE} and ${MAX_TEXT_SCALE}`);
      }
    }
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

/** Returns a deterministic unused ID based on the IDs in the document. */
export function generateTextNodeId(document: CanvasTextDocument): string {
  const ids = new Set(document.nodes.map((node) => node.id));
  let largest = 0n;
  for (const id of ids) {
    const match = /^text-(\d+)$/.exec(id);
    if (match !== null) {
      const suffix = match[1];
      if (suffix !== undefined) {
        const numericSuffix = BigInt(suffix);
        if (numericSuffix > largest) {
          largest = numericSuffix;
        }
      }
    }
  }

  return `text-${largest + 1n}`;
}

export function findTextNode(state: EditorState, id: string): TextNode | undefined {
  return state.document.nodes[findTextNodeIndex(state, id)];
}

export function addTextNode(state: EditorState, node: TextNode): EditorState {
  if (node.text.length === 0) {
    return state;
  }
  if (findTextNode(state, node.id) !== undefined) {
    throw new DocumentValidationError("node.id", `duplicate ID ${JSON.stringify(node.id)}`);
  }
  validateTextNode(node);
  return mutateNodes(state, (nodes) => {
    nodes.push(copyTextNode(node));
  });
}

export function insertTextNode(state: EditorState, node: TextNode, index: number): EditorState {
  if (node.text.length === 0) {
    return state;
  }
  if (!Number.isInteger(index) || index < 0 || index > state.document.nodes.length) {
    throw new RangeError("index must be an integer within the node list");
  }
  if (findTextNode(state, node.id) !== undefined) {
    throw new DocumentValidationError("node.id", `duplicate ID ${JSON.stringify(node.id)}`);
  }
  validateTextNode(node);
  return mutateNodes(state, (nodes) => {
    nodes.splice(index, 0, copyTextNode(node));
  });
}

export function editTextNode(
  state: EditorState,
  id: string,
  changes: TextNodeChanges,
): EditorState {
  const index = findTextNodeIndex(state, id);
  if (index < 0 || changes.text === "") {
    return state;
  }
  const previous = state.document.nodes[index];
  if (previous === undefined) {
    return state;
  }
  const updatedValue: Omit<TextNode, "scale"> & { scale?: number | undefined } = {
    ...previous,
    ...changes,
  };
  if ("scale" in changes && changes.scale === undefined) {
    delete updatedValue.scale;
  }
  const updated = updatedValue as TextNode;
  validateTextNode(updated);
  if (textNodesEqual(previous, updated)) {
    return state;
  }
  return mutateNodes(state, (nodes) => {
    nodes[index] = updated;
  });
}

export function removeTextNode(state: EditorState, id: string): EditorState {
  const index = findTextNodeIndex(state, id);
  if (index < 0) {
    return state;
  }
  return mutateNodes(state, (nodes) => {
    nodes.splice(index, 1);
  });
}

export function documentsEqual(a: CanvasTextDocument, b: CanvasTextDocument): boolean {
  if (
    a.version !== b.version ||
    a.page.width !== b.page.width ||
    a.page.height !== b.page.height ||
    a.nodes.length !== b.nodes.length
  ) {
    return false;
  }
  return a.nodes.every((node, index) => {
    const other = b.nodes[index];
    return other !== undefined && textNodesEqual(node, other);
  });
}

export function editorStatesEqual(a: EditorState, b: EditorState): boolean {
  return documentsEqual(a.document, b.document);
}

function findTextNodeIndex(state: EditorState, id: string): number {
  return state.document.nodes.findIndex((node) => node.id === id);
}

function mutateNodes(state: EditorState, mutate: (nodes: TextNode[]) => void): EditorState {
  const nodes = [...state.document.nodes];
  mutate(nodes);
  const document: CanvasTextDocument = { ...state.document, nodes };
  validateDocument(document);
  return { ...state, document };
}

function validateTextNode(node: TextNode): void {
  validateDocument({
    version: CANVAS_TEXT_DOCUMENT_VERSION,
    page: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    nodes: [node],
  });
}

function copyTextNode(node: TextNode): TextNode {
  return { ...node };
}

function textNodesEqual(a: TextNode, b: TextNode): boolean {
  return a.id === b.id && a.type === b.type && a.x === b.x && a.y === b.y &&
    a.text === b.text && (a.scale ?? 1) === (b.scale ?? 1);
}

function validateCoordinate(value: unknown, name: string, maximum: number, path: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(`${path}.${name}`, "must be a finite number");
  }
  if (value < 0 || value > maximum) {
    fail(`${path}.${name}`, `must be between 0 and ${maximum}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new DocumentValidationError(path, message);
}
