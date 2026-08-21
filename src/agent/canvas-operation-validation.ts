import {
  CANVAS_TEXT_DOCUMENT_VERSION,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type CanvasNode,
  type CanvasTextDocument,
  copyCanvasNode,
  createDocument,
  indexOfNode,
  isRecord,
  validateDocument,
} from "../document/model.js";
import {
  CANVAS_OPERATION_VERSION,
  CanvasOperationValidationError,
  type CanvasOperation,
} from "./canvas-protocol.js";

const COMMON_NODE_FIELDS = ["id", "type", "x", "y", "scale"] as const;
const POINT_FIELDS = ["x", "y", "pressure"] as const;
const OPERATION_FIELDS = ["version", "operationId", "sequence", "type"] as const;
const TARGETED_OPERATION_FIELDS = [...OPERATION_FIELDS, "nodeId", "expectedRevision"] as const;

/** Fields an agent may set on an existing node, per node type. */
const EDITABLE_NODE_FIELDS: Readonly<Record<CanvasNode["type"], readonly string[]>> = {
  text: ["text", "fontFamily", "fontSize", "maxWidth"],
  stroke: ["points", "width", "color"],
};

/** Text fields that `null` clears back to the renderer default. */
const CLEARABLE_TEXT_FIELDS = ["fontFamily", "fontSize", "maxWidth"] as const;

export function invalid(path: string, message: string): never {
  throw new CanvasOperationValidationError(path, message);
}

export function requireId(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) {
    invalid(path, "must be a non-empty string no longer than 200 characters");
  }
  return value;
}

export function requireRevision(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    invalid(path, "must be a non-negative safe integer");
  }
  return value as number;
}

export function assertOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
): void {
  const supported = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!supported.has(key)) invalid(`${path}.${key}`, "is not a supported field");
  }
}

export function encodedSize(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    invalid("message", "must be JSON serializable");
  }
}

export function unwrapOperationsPayload(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) invalid("message", "must be an object");
  if (value.type === "run.operations") {
    if (!isRecord(value.payload)) invalid("message.payload", "must be an object");
    return value.payload;
  }
  return value;
}

export function validateOperation(value: unknown, path: string): CanvasOperation {
  if (!isRecord(value)) invalid(path, "must be an object");
  if (value.version !== CANVAS_OPERATION_VERSION) {
    invalid(`${path}.version`, `unsupported version ${String(value.version)}`);
  }
  const operationId = requireId(value.operationId, `${path}.operationId`);
  if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) < 0) {
    invalid(`${path}.sequence`, "must be a non-negative safe integer");
  }
  const sequence = value.sequence as number;

  if (value.type === "add") {
    assertOnlyKeys(value, [...OPERATION_FIELDS, "node"], path);
    try {
      assertSupportedNodeShape(value.node, `${path}.node`);
      const document = createDocument([value.node as CanvasNode]);
      return {
        version: CANVAS_OPERATION_VERSION,
        operationId,
        sequence,
        type: "add",
        node: copyCanvasNode(document.nodes[0]!),
      };
    } catch (error) {
      invalid(`${path}.node`, error instanceof Error ? error.message : "must be a valid canvas node");
    }
  }

  if (value.type === "update" || value.type === "transform" || value.type === "remove") {
    assertOnlyKeys(
      value,
      value.type === "update"
        ? [...TARGETED_OPERATION_FIELDS, "changes"]
        : value.type === "transform"
          ? [...TARGETED_OPERATION_FIELDS, "x", "y", "scale"]
          : TARGETED_OPERATION_FIELDS,
      path,
    );
    const target = {
      version: CANVAS_OPERATION_VERSION,
      operationId,
      sequence,
      nodeId: requireId(value.nodeId, `${path}.nodeId`),
      ...optionalRevision(value.expectedRevision, `${path}.expectedRevision`),
    };
    if (value.type === "remove") return { ...target, type: "remove" };
    if (value.type === "update") {
      if (!isRecord(value.changes)) invalid(`${path}.changes`, "must be an object");
      assertPointShapes(value.changes.points, `${path}.changes.points`);
      return { ...target, type: "update", changes: { ...value.changes } };
    }
    if (value.x === undefined && value.y === undefined && value.scale === undefined) {
      invalid(path, "must include x, y, or scale");
    }
    return {
      ...target,
      type: "transform",
      ...(value.x === undefined ? {} : { x: finitePageCoordinate(value.x, PAGE_WIDTH, `${path}.x`) }),
      ...(value.y === undefined ? {} : { y: finitePageCoordinate(value.y, PAGE_HEIGHT, `${path}.y`) }),
      ...(value.scale === undefined ? {} : { scale: finiteNumber(value.scale, `${path}.scale`) }),
    };
  }

  invalid(`${path}.type`, `unsupported operation ${JSON.stringify(value.type)}`);
}

export function applyOperation(
  document: CanvasTextDocument,
  operation: CanvasOperation,
  addedNodeIds: Set<string>,
  path: string,
): CanvasTextDocument {
  const nodes = document.nodes.map(copyCanvasNode);
  if (operation.type === "add") {
    if (indexOfNode(nodes, operation.node.id) >= 0 || addedNodeIds.has(operation.node.id)) {
      invalid(`${path}.node.id`, "must be unique within the document and run");
    }
    addedNodeIds.add(operation.node.id);
    nodes.push(copyCanvasNode(operation.node));
  } else {
    const index = indexOfNode(nodes, operation.nodeId);
    const current = nodes[index];
    if (current === undefined) invalid(`${path}.nodeId`, `unknown node ${JSON.stringify(operation.nodeId)}`);
    if (operation.type === "remove") nodes.splice(index, 1);
    else if (operation.type === "transform") nodes[index] = transformNode(current, operation);
    else nodes[index] = updateNode(current, operation.changes, path);
  }
  const next = {
    version: CANVAS_TEXT_DOCUMENT_VERSION,
    page: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    nodes,
  } as CanvasTextDocument;
  try {
    validateDocument(next);
  } catch (error) {
    invalid(path, error instanceof Error ? error.message : "would produce an invalid document");
  }
  return next;
}

function transformNode(
  current: CanvasNode,
  changes: { readonly x?: number; readonly y?: number; readonly scale?: number },
): CanvasNode {
  return copyCanvasNode({
    ...current,
    ...(changes.x === undefined ? {} : { x: changes.x }),
    ...(changes.y === undefined ? {} : { y: changes.y }),
    ...(changes.scale === undefined ? {} : { scale: changes.scale }),
  } as CanvasNode);
}

function updateNode(
  current: CanvasNode,
  changes: Readonly<Record<string, unknown>>,
  path: string,
): CanvasNode {
  const allowed = new Set(EDITABLE_NODE_FIELDS[current.type]);
  for (const key of Object.keys(changes)) {
    if (!allowed.has(key)) invalid(`${path}.changes.${key}`, `is not supported for ${current.type} nodes`);
  }
  if (Object.keys(changes).length === 0) invalid(`${path}.changes`, "must not be empty");
  const updated = { ...current, ...changes } as Record<string, unknown>;
  if (current.type === "text") {
    for (const key of CLEARABLE_TEXT_FIELDS) {
      if (changes[key] === null) delete updated[key];
    }
  }
  return copyCanvasNode(updated as unknown as CanvasNode);
}

function assertSupportedNodeShape(value: unknown, path: string): void {
  if (!isRecord(value)) invalid(path, "must be an object");
  const fields = EDITABLE_NODE_FIELDS[value.type as CanvasNode["type"]];
  if (fields === undefined) {
    invalid(`${path}.type`, `unsupported node type ${JSON.stringify(value.type)}`);
  }
  assertOnlyKeys(value, [...COMMON_NODE_FIELDS, ...fields], path);
  if (value.type === "stroke") assertPointShapes(value.points, `${path}.points`);
}

function assertPointShapes(points: unknown, path: string): void {
  if (!Array.isArray(points)) return;
  for (let index = 0; index < points.length; index += 1) {
    const point: unknown = points[index];
    if (!isRecord(point)) invalid(`${path}[${index}]`, "must be an object");
    assertOnlyKeys(point, POINT_FIELDS, `${path}[${index}]`);
  }
}

function optionalRevision(value: unknown, path: string): { expectedRevision?: number } {
  return value === undefined ? {} : { expectedRevision: requireRevision(value, path) };
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(path, "must be a finite number");
  return value;
}

function finitePageCoordinate(value: unknown, maximum: number, path: string): number {
  const coordinate = finiteNumber(value, path);
  if (coordinate < 0 || coordinate > maximum) invalid(path, `must be between 0 and ${maximum}`);
  return coordinate;
}
