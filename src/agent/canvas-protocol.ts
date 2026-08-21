import type { CanvasNode, CanvasTextDocument } from "../document/model.js";

export const CANVAS_OPERATION_VERSION = 1 as const;
export const DEFAULT_MAX_AGENT_MESSAGE_BYTES = 64 * 1024;
export const DEFAULT_MAX_AGENT_OPERATIONS = 1_000;
export const DEFAULT_MAX_AGENT_OPERATIONS_PER_MESSAGE = 100;

interface CanvasOperationBase {
  readonly version: typeof CANVAS_OPERATION_VERSION;
  readonly operationId: string;
  readonly sequence: number;
}

interface TargetedCanvasOperation extends CanvasOperationBase {
  readonly nodeId: string;
  readonly expectedRevision?: number;
}

export interface AddCanvasOperation extends CanvasOperationBase {
  readonly type: "add";
  readonly node: CanvasNode;
}

export interface UpdateCanvasOperation extends TargetedCanvasOperation {
  readonly type: "update";
  readonly changes: Readonly<Record<string, unknown>>;
}

export interface TransformCanvasOperation extends TargetedCanvasOperation {
  readonly type: "transform";
  readonly x?: number;
  readonly y?: number;
  readonly scale?: number;
}

export interface RemoveCanvasOperation extends TargetedCanvasOperation {
  readonly type: "remove";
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
  "run.conflict",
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
    readonly revision?: number;
    readonly nodeRevisions?: Readonly<Record<string, number>>;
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

export interface RunConflictEvent {
  readonly type: "run.conflict";
  readonly payload: {
    readonly version: typeof CANVAS_OPERATION_VERSION;
    readonly runId: string;
    readonly conflicts: readonly CanvasOperationConflict[];
    readonly revision: number;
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
  | RunConflictEvent
  | RunCompletedEvent
  | RunFailedEvent
  | RunCancelledEvent;

export interface AgentPreviewPatchLimits {
  readonly maxMessageBytes?: number;
  readonly maxOperations?: number;
  readonly maxOperationsPerMessage?: number;
}

export interface AgentPreviewPatchOptions extends AgentPreviewPatchLimits {
  /** Runtime revision metadata captured with the document. */
  readonly revision?: number;
  readonly nodeRevisions?: Readonly<Record<string, number>>;
  /** Defaults to true when runtime revision metadata is supplied. */
  readonly requireExpectedRevisions?: boolean;
}

export interface CanvasOperationConflict {
  readonly operationId: string;
  readonly nodeId: string;
  readonly expectedRevision: number;
  readonly actualRevision: number;
  readonly latestNode?: CanvasNode;
}

export interface CanvasOperationApplyResult {
  readonly document: Readonly<CanvasTextDocument>;
  readonly revision: number;
  readonly nodeRevisions: Readonly<Record<string, number>>;
  readonly conflicts: readonly CanvasOperationConflict[];
}

export class CanvasOperationValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "CanvasOperationValidationError";
    this.path = path;
  }
}
