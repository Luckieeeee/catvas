import {
  type CanvasNode,
  type CanvasTextDocument,
  type RuntimeDocumentSnapshot,
  canvasNodesEqual,
  copyCanvasNode,
  copyDocument,
  indexOfNode,
  validateDocument,
} from "../document/model.js";
import { AgentPatchCommand, nodePatches } from "../editor/commands/agent-patch-command.js";
import {
  CANVAS_OPERATION_VERSION,
  DEFAULT_MAX_AGENT_MESSAGE_BYTES,
  DEFAULT_MAX_AGENT_OPERATIONS,
  DEFAULT_MAX_AGENT_OPERATIONS_PER_MESSAGE,
  type AddCanvasOperation,
  type AgentPreviewPatchLimits,
  type AgentPreviewPatchOptions,
  type CanvasOperation,
  type CanvasOperationApplyResult,
  type CanvasOperationConflict,
} from "./canvas-protocol.js";
import {
  applyOperation,
  assertOnlyKeys,
  encodedSize,
  invalid,
  requireId,
  requireRevision,
  unwrapOperationsPayload,
  validateOperation,
} from "./canvas-operation-validation.js";

export * from "./canvas-protocol.js";
export {
  AgentPatchCommand,
  type AgentNodePatch,
  type AgentNodePatchSide,
} from "../editor/commands/agent-patch-command.js";

/**
 * A validated, non-committing projection of one streamed agent run.
 * The base document is copied once and is never mutated.
 */
export class AgentPreviewPatch {
  readonly runId: string;
  private readonly base: CanvasTextDocument;
  private preview: CanvasTextDocument;
  private committed: CanvasTextDocument;
  private committedRevision: number;
  private documentRevision: number;
  private nodeRevisions = new Map<string, number>();
  private touchedNodeIds = new Set<string>();
  private conflictedNodeIds = new Set<string>();
  private operationIds = new Set<string>();
  private addedNodeIds = new Set<string>();
  private lastSequence = -1;
  private operationCount = 0;
  private readonly limits: Required<AgentPreviewPatchLimits>;
  private readonly requireExpectedRevisions: boolean;

  constructor(
    base: Readonly<CanvasTextDocument>,
    runId: string,
    options: AgentPreviewPatchOptions = {},
  ) {
    validateDocument(base);
    this.runId = requireId(runId, "runId");
    this.base = copyDocument(base);
    this.preview = copyDocument(base);
    this.committed = copyDocument(base);
    this.documentRevision = requireRevision(options.revision ?? 0, "revision");
    this.committedRevision = this.documentRevision;
    for (const node of base.nodes) {
      this.nodeRevisions.set(
        node.id,
        requireRevision(options.nodeRevisions?.[node.id] ?? 0, `nodeRevisions.${node.id}`),
      );
      this.addedNodeIds.add(node.id);
    }
    this.requireExpectedRevisions = options.requireExpectedRevisions ?? options.nodeRevisions !== undefined;
    this.limits = {
      maxMessageBytes: options.maxMessageBytes ?? DEFAULT_MAX_AGENT_MESSAGE_BYTES,
      maxOperations: options.maxOperations ?? DEFAULT_MAX_AGENT_OPERATIONS,
      maxOperationsPerMessage: options.maxOperationsPerMessage ?? DEFAULT_MAX_AGENT_OPERATIONS_PER_MESSAGE,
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

  getTouchedNodeIds(): readonly string[] {
    return [...this.touchedNodeIds];
  }

  getRevisionSnapshot(): Omit<CanvasOperationApplyResult, "conflicts"> {
    return {
      document: this.getSnapshot(),
      revision: this.documentRevision,
      nodeRevisions: Object.freeze(Object.fromEntries(this.nodeRevisions)),
    };
  }

  /** Rebase the preview over user edits that occurred outside the locked agent nodes. */
  rebase(snapshot: RuntimeDocumentSnapshot): Readonly<CanvasTextDocument> {
    validateDocument(snapshot.document);
    requireRevision(snapshot.revision, "snapshot.revision");
    const desired = new Map<string, CanvasNode | undefined>();
    for (const id of this.touchedNodeIds) {
      const previouslyCommitted = this.committed.nodes.find((node) => node.id === id);
      const newlyCommitted = snapshot.document.nodes.find((node) => node.id === id);
      if (!canvasNodesEqual(previouslyCommitted, newlyCommitted)) {
        desired.set(id, newlyCommitted);
        this.conflictedNodeIds.add(id);
        const latestRevision = snapshot.nodeRevisions[id];
        if (latestRevision !== undefined) {
          this.nodeRevisions.set(id, requireRevision(latestRevision, `snapshot.nodeRevisions.${id}`));
        }
      } else {
        desired.set(id, this.preview.nodes.find((node) => node.id === id));
      }
    }
    this.committed = copyDocument(snapshot.document);
    this.documentRevision += Math.max(0, snapshot.revision - this.committedRevision);
    this.committedRevision = snapshot.revision;
    for (const [id, value] of Object.entries(snapshot.nodeRevisions)) {
      if (!this.touchedNodeIds.has(id)) {
        this.nodeRevisions.set(id, requireRevision(value, `snapshot.nodeRevisions.${id}`));
      }
    }
    const nodes = this.committed.nodes.map(copyCanvasNode);
    for (const [id, node] of desired) {
      const index = indexOfNode(nodes, id);
      if (node === undefined) {
        if (index >= 0) nodes.splice(index, 1);
      } else if (index >= 0) {
        nodes[index] = copyCanvasNode(node);
      } else {
        nodes.push(copyCanvasNode(node));
      }
    }
    this.preview = copyDocument({ ...this.committed, nodes });
    return this.getSnapshot();
  }

  hasChanges(): boolean {
    return nodePatches(this.base, this.preview)
      .some((patch) => this.touchedNodeIds.has(patch.nodeId) && !this.conflictedNodeIds.has(patch.nodeId));
  }

  /** Validates the entire message before exposing any operation from it. */
  applyMessage(value: unknown): CanvasOperationApplyResult {
    const operations = this.readMessageOperations(value);

    // Apply to detached validation state first, making each message atomic too.
    let candidate = copyDocument(this.preview);
    let revision = this.documentRevision;
    const nodeRevisions = new Map(this.nodeRevisions);
    const touchedNodeIds = new Set(this.touchedNodeIds);
    const conflictedNodeIds = new Set(this.conflictedNodeIds);
    const conflicts: CanvasOperationConflict[] = [];
    const operationIds = new Set(this.operationIds);
    const addedNodeIds = new Set(this.addedNodeIds);
    let sequence = this.lastSequence;
    for (let index = 0; index < operations.length; index += 1) {
      const path = `message.operations[${index}]`;
      const operation = validateOperation(operations[index], path);
      if (operationIds.has(operation.operationId)) {
        invalid(`${path}.operationId`, "must be unique within the run");
      }
      if (operation.sequence <= sequence) {
        invalid(`${path}.sequence`, "must increase monotonically within the run");
      }
      operationIds.add(operation.operationId);
      sequence = operation.sequence;
      const conflict = operation.type === "add"
        ? undefined
        : this.detectConflict(operation, nodeRevisions, candidate, path);
      if (conflict !== undefined) {
        conflicts.push(conflict);
        continue;
      }
      candidate = applyOperation(candidate, operation, addedNodeIds, path);
      revision += 1;
      const nodeId = operation.type === "add" ? operation.node.id : operation.nodeId;
      touchedNodeIds.add(nodeId);
      conflictedNodeIds.delete(nodeId);
      nodeRevisions.set(nodeId, revision);
    }

    this.preview = candidate;
    this.lastSequence = sequence;
    this.operationCount += operations.length;
    this.documentRevision = revision;
    // The candidate collections were built detached, so commit them by swapping.
    this.operationIds = operationIds;
    this.addedNodeIds = addedNodeIds;
    this.nodeRevisions = nodeRevisions;
    this.touchedNodeIds = touchedNodeIds;
    this.conflictedNodeIds = conflictedNodeIds;
    return Object.freeze({
      ...this.getRevisionSnapshot(),
      conflicts: Object.freeze(conflicts),
    });
  }

  private readMessageOperations(value: unknown): readonly unknown[] {
    const payload = unwrapOperationsPayload(value);
    if (encodedSize(value) > this.limits.maxMessageBytes) {
      invalid("message", `must not exceed ${this.limits.maxMessageBytes} bytes`);
    }
    if (payload.version !== CANVAS_OPERATION_VERSION) {
      invalid("message.version", `unsupported version ${String(payload.version)}`);
    }
    assertOnlyKeys(payload, ["version", "runId", "operations"], "message");
    if (payload.runId !== this.runId) invalid("message.runId", "does not match the active run");
    if (!Array.isArray(payload.operations)) invalid("message.operations", "must be an array");
    const operations = payload.operations as readonly unknown[];
    if (operations.length > this.limits.maxOperationsPerMessage) {
      invalid("message.operations", `must contain at most ${this.limits.maxOperationsPerMessage} operations`);
    }
    if (this.operationCount + operations.length > this.limits.maxOperations) {
      invalid("message.operations", `run must contain at most ${this.limits.maxOperations} operations`);
    }
    return operations;
  }

  private detectConflict(
    operation: Exclude<CanvasOperation, AddCanvasOperation>,
    nodeRevisions: ReadonlyMap<string, number>,
    candidate: Readonly<CanvasTextDocument>,
    path: string,
  ): CanvasOperationConflict | undefined {
    const actualRevision = nodeRevisions.get(operation.nodeId) ?? 0;
    const expectedRevision = operation.expectedRevision ?? actualRevision;
    if (operation.expectedRevision === undefined && this.requireExpectedRevisions) {
      invalid(`${path}.expectedRevision`, "is required for updates and removals");
    }
    if (expectedRevision === actualRevision) return undefined;
    const latestNode = candidate.nodes[indexOfNode(candidate.nodes, operation.nodeId)];
    return Object.freeze({
      operationId: operation.operationId,
      nodeId: operation.nodeId,
      expectedRevision,
      actualRevision,
      ...(latestNode === undefined ? {} : { latestNode: copyCanvasNode(latestNode) }),
    });
  }

  applyOperations(operations: readonly CanvasOperation[]): CanvasOperationApplyResult {
    return this.applyMessage({ version: CANVAS_OPERATION_VERSION, runId: this.runId, operations });
  }

  createCommand(): AgentPatchCommand {
    if (!this.hasChanges()) throw new Error("The agent preview does not contain any changes");
    const acceptedNodeIds = new Set(
      [...this.touchedNodeIds].filter((id) => !this.conflictedNodeIds.has(id)),
    );
    return new AgentPatchCommand(this.base, this.preview, acceptedNodeIds);
  }
}
