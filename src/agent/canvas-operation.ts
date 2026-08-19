import {
  CANVAS_TEXT_DOCUMENT_VERSION,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type CanvasNode,
  type CanvasTextDocument,
  copyCanvasNode,
  createDocument,
  documentsEqual,
  isRecord,
  validateDocument,
} from "../document/model.js";
import type { Command } from "../editor/commands/command.js";
import type { EditorState } from "../document/model.js";

export const CANVAS_OPERATION_VERSION = 1 as const;
export const DEFAULT_MAX_AGENT_MESSAGE_BYTES = 64 * 1024;
export const DEFAULT_MAX_AGENT_OPERATIONS = 1_000;
export const DEFAULT_MAX_AGENT_OPERATIONS_PER_MESSAGE = 100;

interface CanvasOperationBase {
  readonly version: typeof CANVAS_OPERATION_VERSION;
  readonly operationId: string;
  readonly sequence: number;
}

export interface AddCanvasOperation extends CanvasOperationBase {
  readonly type: "add";
  readonly node: CanvasNode;
}

export interface UpdateCanvasOperation extends CanvasOperationBase {
  readonly type: "update";
  readonly nodeId: string;
  readonly changes: Readonly<Record<string, unknown>>;
}

export interface TransformCanvasOperation extends CanvasOperationBase {
  readonly type: "transform";
  readonly nodeId: string;
  readonly x?: number;
  readonly y?: number;
  readonly scale?: number;
}

export interface RemoveCanvasOperation extends CanvasOperationBase {
  readonly type: "remove";
  readonly nodeId: string;
}

export type CanvasOperation =
  | AddCanvasOperation
  | UpdateCanvasOperation
  | TransformCanvasOperation
  | RemoveCanvasOperation;

export interface CanvasOperationsMessage {
  readonly version: typeof CANVAS_OPERATION_VERSION;
  readonly runId: string;
  readonly operations: readonly CanvasOperation[];
}

export const CANVAS_PROTOCOL_EVENT_TYPES = [
  "canvas.snapshot",
  "canvas.changed",
  "run.started",
  "run.operations",
  "run.completed",
  "run.failed",
  "run.cancelled",
] as const;

export interface CanvasSnapshotEvent {
  readonly type: "canvas.snapshot";
  readonly payload: {
    readonly version: typeof CANVAS_OPERATION_VERSION;
    readonly runId: string;
    readonly document: CanvasTextDocument;
  };
}

export interface CanvasChangedEvent {
  readonly type: "canvas.changed";
  readonly payload: CanvasSnapshotEvent["payload"];
}

export interface RunStartedEvent {
  readonly type: "run.started";
  readonly payload: {
    readonly version: typeof CANVAS_OPERATION_VERSION;
    readonly runId: string;
    readonly request?: unknown;
  };
}

export interface RunOperationsEvent {
  readonly type: "run.operations";
  readonly payload: CanvasOperationsMessage;
}

export interface RunCompletedEvent {
  readonly type: "run.completed";
  readonly payload: {
    readonly version: typeof CANVAS_OPERATION_VERSION;
    readonly runId: string;
  };
}

export interface RunFailedEvent {
  readonly type: "run.failed";
  readonly payload: RunCompletedEvent["payload"] & { readonly message?: string };
}

export interface RunCancelledEvent {
  readonly type: "run.cancelled";
  readonly payload: RunCompletedEvent["payload"] & {
    readonly message?: string;
    readonly reason?: string;
  };
}

export type CanvasProtocolEvent =
  | CanvasSnapshotEvent
  | CanvasChangedEvent
  | RunStartedEvent
  | RunOperationsEvent
  | RunCompletedEvent
  | RunFailedEvent
  | RunCancelledEvent;

export interface AgentPreviewPatchLimits {
  readonly maxMessageBytes?: number;
  readonly maxOperations?: number;
  readonly maxOperationsPerMessage?: number;
}

export class CanvasOperationValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "CanvasOperationValidationError";
    this.path = path;
  }
}

export interface AgentNodePatch {
  readonly nodeId: string;
  readonly before?: CanvasNode;
  readonly after?: CanvasNode;
  readonly beforeIndex?: number;
  readonly afterIndex?: number;
}

/**
 * A validated, non-committing projection of one streamed agent run.
 * The base document is copied once and is never mutated.
 */
export class AgentPreviewPatch {
  readonly runId: string;
  private readonly base: CanvasTextDocument;
  private preview: CanvasTextDocument;
  private readonly operationIds = new Set<string>();
  private readonly addedNodeIds = new Set<string>();
  private lastSequence = -1;
  private operationCount = 0;
  private readonly limits: Required<AgentPreviewPatchLimits>;

  constructor(
    base: Readonly<CanvasTextDocument>,
    runId: string,
    limits: AgentPreviewPatchLimits = {},
  ) {
    validateDocument(base);
    this.runId = requireId(runId, "runId");
    this.base = copyDocument(base);
    this.preview = copyDocument(base);
    for (const node of base.nodes) this.addedNodeIds.add(node.id);
    this.limits = {
      maxMessageBytes: limits.maxMessageBytes ?? DEFAULT_MAX_AGENT_MESSAGE_BYTES,
      maxOperations: limits.maxOperations ?? DEFAULT_MAX_AGENT_OPERATIONS,
      maxOperationsPerMessage: limits.maxOperationsPerMessage ?? DEFAULT_MAX_AGENT_OPERATIONS_PER_MESSAGE,
    };
    for (const [name, value] of Object.entries(this.limits)) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive integer`);
      }
    }
  }

  get operationLength(): number {
    return this.operationCount;
  }

  getSnapshot(): Readonly<CanvasTextDocument> {
    return copyDocument(this.preview);
  }

  getBaseSnapshot(): Readonly<CanvasTextDocument> {
    return copyDocument(this.base);
  }

  hasChanges(): boolean {
    return !documentsEqual(this.base, this.preview);
  }

  /** Validates the entire message before exposing any operation from it. */
  applyMessage(value: unknown): Readonly<CanvasTextDocument> {
    const payload = unwrapOperationsPayload(value);
    const bytes = encodedSize(value);
    if (bytes > this.limits.maxMessageBytes) {
      invalid("message", `must not exceed ${this.limits.maxMessageBytes} bytes`);
    }
    if (payload.version !== CANVAS_OPERATION_VERSION) {
      invalid("message.version", `unsupported version ${String(payload.version)}`);
    }
    assertOnlyKeys(payload, ["version", "runId", "operations"], "message");
    if (payload.runId !== this.runId) invalid("message.runId", "does not match the active run");
    if (!Array.isArray(payload.operations)) invalid("message.operations", "must be an array");
    if (payload.operations.length > this.limits.maxOperationsPerMessage) {
      invalid("message.operations", `must contain at most ${this.limits.maxOperationsPerMessage} operations`);
    }
    if (this.operationCount + payload.operations.length > this.limits.maxOperations) {
      invalid("message.operations", `run must contain at most ${this.limits.maxOperations} operations`);
    }

    // Apply to detached validation state first, making each message atomic too.
    let candidate = copyDocument(this.preview);
    const operationIds = new Set(this.operationIds);
    const addedNodeIds = new Set(this.addedNodeIds);
    let sequence = this.lastSequence;
    for (let index = 0; index < payload.operations.length; index += 1) {
      const operation = validateOperation(payload.operations[index], `message.operations[${index}]`);
      if (operationIds.has(operation.operationId)) {
        invalid(`message.operations[${index}].operationId`, "must be unique within the run");
      }
      if (operation.sequence <= sequence) {
        invalid(`message.operations[${index}].sequence`, "must increase monotonically within the run");
      }
      operationIds.add(operation.operationId);
      sequence = operation.sequence;
      candidate = applyOperation(candidate, operation, addedNodeIds, `message.operations[${index}]`);
    }

    this.preview = candidate;
    this.lastSequence = sequence;
    this.operationCount += payload.operations.length;
    this.operationIds.clear();
    for (const id of operationIds) this.operationIds.add(id);
    this.addedNodeIds.clear();
    for (const id of addedNodeIds) this.addedNodeIds.add(id);
    return this.getSnapshot();
  }

  applyOperations(operations: readonly CanvasOperation[]): Readonly<CanvasTextDocument> {
    return this.applyMessage({ version: CANVAS_OPERATION_VERSION, runId: this.runId, operations });
  }

  createCommand(): AgentPatchCommand {
    if (!this.hasChanges()) throw new Error("The agent preview does not contain any changes");
    return new AgentPatchCommand(this.base, this.preview);
  }
}

/** One history command for every node-level before/after value in an accepted run. */
export class AgentPatchCommand implements Command {
  readonly changes: readonly AgentNodePatch[];
  private readonly beforeDocument: CanvasTextDocument;
  private readonly afterDocument: CanvasTextDocument;

  constructor(before: Readonly<CanvasTextDocument>, after: Readonly<CanvasTextDocument>) {
    validateDocument(before);
    validateDocument(after);
    this.beforeDocument = copyDocument(before);
    this.afterDocument = copyDocument(after);
    this.changes = Object.freeze(nodePatches(before, after));
  }

  do(state: EditorState): EditorState {
    return documentsEqual(state.document, this.afterDocument)
      ? state
      : { ...state, document: copyDocument(this.afterDocument) };
  }

  undo(state: EditorState): EditorState {
    return documentsEqual(state.document, this.beforeDocument)
      ? state
      : { ...state, document: copyDocument(this.beforeDocument) };
  }
}

function applyOperation(
  document: CanvasTextDocument,
  operation: CanvasOperation,
  addedNodeIds: Set<string>,
  path: string,
): CanvasTextDocument {
  const nodes = document.nodes.map(copyCanvasNode);
  if (operation.type === "add") {
    if (nodes.some((node) => node.id === operation.node.id) || addedNodeIds.has(operation.node.id)) {
      invalid(`${path}.node.id`, "must be unique within the document and run");
    }
    addedNodeIds.add(operation.node.id);
    nodes.push(copyCanvasNode(operation.node));
  } else {
    const index = nodes.findIndex((node) => node.id === operation.nodeId);
    const current = nodes[index];
    if (current === undefined) invalid(`${path}.nodeId`, `unknown node ${JSON.stringify(operation.nodeId)}`);
    if (operation.type === "remove") {
      nodes.splice(index, 1);
    } else if (operation.type === "transform") {
      nodes[index] = copyCanvasNode({
        ...current,
        ...(operation.x === undefined ? {} : { x: operation.x }),
        ...(operation.y === undefined ? {} : { y: operation.y }),
        ...(operation.scale === undefined ? {} : { scale: operation.scale }),
      } as CanvasNode);
    } else {
      const allowed = current.type === "text"
        ? new Set(["text", "fontFamily", "fontSize", "maxWidth"])
        : new Set(["points", "width", "color"]);
      for (const key of Object.keys(operation.changes)) {
        if (!allowed.has(key)) invalid(`${path}.changes.${key}`, `is not supported for ${current.type} nodes`);
      }
      if (Object.keys(operation.changes).length === 0) invalid(`${path}.changes`, "must not be empty");
      const updatedValue = { ...current, ...operation.changes } as Record<string, unknown>;
      if (current.type === "text") {
        for (const key of ["fontFamily", "fontSize", "maxWidth"] as const) {
          if (operation.changes[key] === null) delete updatedValue[key];
        }
      }
      const updated = updatedValue as unknown as CanvasNode;
      nodes[index] = copyCanvasNode(updated);
    }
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

function validateOperation(value: unknown, path: string): CanvasOperation {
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
    assertOnlyKeys(value, ["version", "operationId", "sequence", "type", "node"], path);
    try {
      assertSupportedNodeShape(value.node, `${path}.node`);
      const document = createDocument([value.node as CanvasNode]);
      return { version: 1, operationId, sequence, type: "add", node: copyCanvasNode(document.nodes[0]!) };
    } catch (error) {
      invalid(`${path}.node`, error instanceof Error ? error.message : "must be a valid canvas node");
    }
  }
  if (value.type === "update") {
    assertOnlyKeys(value, ["version", "operationId", "sequence", "type", "nodeId", "changes"], path);
    if (!isRecord(value.changes)) invalid(`${path}.changes`, "must be an object");
    if (Array.isArray(value.changes.points)) {
      for (let index = 0; index < value.changes.points.length; index += 1) {
        const point = value.changes.points[index];
        if (!isRecord(point)) invalid(`${path}.changes.points[${index}]`, "must be an object");
        assertOnlyKeys(point, ["x", "y", "pressure"], `${path}.changes.points[${index}]`);
      }
    }
    return { version: 1, operationId, sequence, type: "update", nodeId: requireId(value.nodeId, `${path}.nodeId`), changes: { ...value.changes } };
  }
  if (value.type === "transform") {
    assertOnlyKeys(value, ["version", "operationId", "sequence", "type", "nodeId", "x", "y", "scale"], path);
    if (value.x === undefined && value.y === undefined && value.scale === undefined) {
      invalid(path, "must include x, y, or scale");
    }
    return {
      version: 1,
      operationId,
      sequence,
      type: "transform",
      nodeId: requireId(value.nodeId, `${path}.nodeId`),
      ...(value.x === undefined ? {} : { x: finitePageCoordinate(value.x, PAGE_WIDTH, `${path}.x`) }),
      ...(value.y === undefined ? {} : { y: finitePageCoordinate(value.y, PAGE_HEIGHT, `${path}.y`) }),
      ...(value.scale === undefined ? {} : { scale: finiteNumber(value.scale, `${path}.scale`) }),
    };
  }
  if (value.type === "remove") {
    assertOnlyKeys(value, ["version", "operationId", "sequence", "type", "nodeId"], path);
    return { version: 1, operationId, sequence, type: "remove", nodeId: requireId(value.nodeId, `${path}.nodeId`) };
  }
  invalid(`${path}.type`, `unsupported operation ${JSON.stringify(value.type)}`);
}

function unwrapOperationsPayload(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) invalid("message", "must be an object");
  if (value.type === "run.operations") {
    if (!isRecord(value.payload)) invalid("message.payload", "must be an object");
    return value.payload;
  }
  return value;
}

function nodePatches(before: Readonly<CanvasTextDocument>, after: Readonly<CanvasTextDocument>): AgentNodePatch[] {
  const ids = new Set([...before.nodes.map(({ id }) => id), ...after.nodes.map(({ id }) => id)]);
  const patches: AgentNodePatch[] = [];
  for (const id of ids) {
    const beforeIndex = before.nodes.findIndex((node) => node.id === id);
    const afterIndex = after.nodes.findIndex((node) => node.id === id);
    const previous = before.nodes[beforeIndex];
    const next = after.nodes[afterIndex];
    if (previous !== undefined && next !== undefined && documentsEqual(
      createDocument([previous]), createDocument([next]),
    ) && beforeIndex === afterIndex) continue;
    patches.push(Object.freeze({
      nodeId: id,
      ...(previous === undefined ? {} : { before: copyCanvasNode(previous), beforeIndex }),
      ...(next === undefined ? {} : { after: copyCanvasNode(next), afterIndex }),
    }));
  }
  return patches;
}

function copyDocument(document: Readonly<CanvasTextDocument>): CanvasTextDocument {
  return {
    ...document,
    page: { ...document.page },
    nodes: document.nodes.map(copyCanvasNode),
  };
}

function requireId(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) {
    invalid(path, "must be a non-empty string no longer than 200 characters");
  }
  return value;
}

function assertOnlyKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  const supported = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!supported.has(key)) invalid(`${path}.${key}`, "is not a supported field");
  }
}

function assertSupportedNodeShape(value: unknown, path: string): void {
  if (!isRecord(value)) invalid(path, "must be an object");
  const common = ["id", "type", "x", "y", "scale"];
  if (value.type === "text") {
    assertOnlyKeys(value, [...common, "text", "fontFamily", "fontSize", "maxWidth"], path);
    return;
  }
  if (value.type === "stroke") {
    assertOnlyKeys(value, [...common, "points", "width", "color"], path);
    if (Array.isArray(value.points)) {
      for (let index = 0; index < value.points.length; index += 1) {
        const point = value.points[index];
        if (!isRecord(point)) invalid(`${path}.points[${index}]`, "must be an object");
        assertOnlyKeys(point, ["x", "y", "pressure"], `${path}.points[${index}]`);
      }
    }
    return;
  }
  invalid(`${path}.type`, `unsupported node type ${JSON.stringify(value.type)}`);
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

function encodedSize(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    invalid("message", "must be JSON serializable");
  }
}

function invalid(path: string, message: string): never {
  throw new CanvasOperationValidationError(path, message);
}
