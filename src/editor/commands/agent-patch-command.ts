import {
  type CanvasNode,
  type CanvasTextDocument,
  type EditorState,
  canvasNodesEqual,
  copyCanvasNode,
  indexOfNode,
  validateDocument,
  withUpdatedNodes,
} from "../../document/model.js";
import type { Command } from "./command.js";

export interface AgentNodePatchSide {
  readonly node: CanvasNode;
  readonly index: number;
  readonly previousNodeId?: string;
  readonly nextNodeId?: string;
}

export interface AgentNodePatch {
  readonly nodeId: string;
  readonly before?: AgentNodePatchSide;
  readonly after?: AgentNodePatchSide;
}

/** One history command for every node-level before/after value in an accepted run. */
export class AgentPatchCommand implements Command {
  readonly changes: readonly AgentNodePatch[];

  constructor(
    before: Readonly<CanvasTextDocument>,
    after: Readonly<CanvasTextDocument>,
    touchedNodeIds?: ReadonlySet<string>,
  ) {
    validateDocument(before);
    validateDocument(after);
    const patches = nodePatches(before, after)
      .filter((patch) => touchedNodeIds === undefined || touchedNodeIds.has(patch.nodeId));
    this.changes = Object.freeze(patches);
  }

  do(state: EditorState): EditorState {
    return applyNodePatches(state, this.changes, "after");
  }

  undo(state: EditorState): EditorState {
    return applyNodePatches(state, [...this.changes].reverse(), "before");
  }
}

/** Node-level before/after diff between two documents. */
export function nodePatches(
  before: Readonly<CanvasTextDocument>,
  after: Readonly<CanvasTextDocument>,
): AgentNodePatch[] {
  const ids = new Set([...before.nodes.map(({ id }) => id), ...after.nodes.map(({ id }) => id)]);
  const patches: AgentNodePatch[] = [];
  for (const id of ids) {
    const previousSide = patchSide(before.nodes, id);
    const nextSide = patchSide(after.nodes, id);
    if (canvasNodesEqual(previousSide?.node, nextSide?.node)) continue;
    patches.push(Object.freeze({
      nodeId: id,
      ...(previousSide === undefined ? {} : { before: previousSide }),
      ...(nextSide === undefined ? {} : { after: nextSide }),
    }));
  }
  return patches;
}

function patchSide(nodes: readonly CanvasNode[], id: string): AgentNodePatchSide | undefined {
  const index = indexOfNode(nodes, id);
  const node = nodes[index];
  if (node === undefined) return undefined;
  return Object.freeze({
    node: copyCanvasNode(node),
    index,
    ...(nodes[index - 1] === undefined ? {} : { previousNodeId: nodes[index - 1]!.id }),
    ...(nodes[index + 1] === undefined ? {} : { nextNodeId: nodes[index + 1]!.id }),
  });
}

function applyNodePatches(
  state: EditorState,
  patches: readonly AgentNodePatch[],
  direction: "before" | "after",
): EditorState {
  let next = state;
  for (const patch of patches) {
    const side = patch[direction];
    const currentIndex = indexOfNode(next.document.nodes, patch.nodeId);
    if (side === undefined) {
      if (currentIndex >= 0) {
        next = withUpdatedNodes(next, next.document.nodes.filter((node) => node.id !== patch.nodeId));
      }
      continue;
    }
    const nodes = next.document.nodes.map(copyCanvasNode);
    if (currentIndex >= 0) nodes[currentIndex] = copyCanvasNode(side.node);
    else nodes.splice(insertionIndex(nodes, side), 0, copyCanvasNode(side.node));
    next = withUpdatedNodes(next, nodes);
  }
  return next;
}

/** Restores a node next to the neighbours it had when the patch was recorded. */
function insertionIndex(nodes: readonly CanvasNode[], side: AgentNodePatchSide): number {
  const nextIndex = side.nextNodeId === undefined ? -1 : indexOfNode(nodes, side.nextNodeId);
  if (nextIndex >= 0) return nextIndex;
  const previousIndex = side.previousNodeId === undefined ? -1 : indexOfNode(nodes, side.previousNodeId);
  if (previousIndex >= 0) return previousIndex + 1;
  return Math.min(side.index, nodes.length);
}
