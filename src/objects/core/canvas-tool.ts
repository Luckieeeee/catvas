import type { CanvasTransform, Point } from "../../canvas/geometry.js";
import type { CanvasNode } from "../../document/model.js";
import type { TextCanvasEditor } from "../../editor/editor-controller.js";

export type CanvasTool = CanvasNode["type"] | "select" | "agent";

export interface CanvasDrawSession<TNode extends CanvasNode = CanvasNode> {
  readonly node: Readonly<TNode>;
  /** Drawing tools can opt out of selecting the new object after commit. */
  readonly selectOnCommit?: boolean;
  update(point: Point, transform: CanvasTransform): boolean;
  commit(controller: TextCanvasEditor): string | undefined;
}

/** Pointer and activation behavior associated with a registered canvas object type. */
export interface CanvasToolType<TNode extends CanvasNode = CanvasNode> {
  readonly type: CanvasTool;
  readonly cursor: string;
  create?(controller: TextCanvasEditor, point: Point): void;
  edit?(controller: TextCanvasEditor, node: Readonly<TNode>): void;
  beginDraw?(point: Point): CanvasDrawSession<TNode>;
}

export function activateObject(
  tool: CanvasToolType,
  controller: TextCanvasEditor,
  node: Readonly<CanvasNode>,
): boolean {
  if (tool.type !== node.type || tool.edit === undefined) {
    return false;
  }
  tool.edit(controller, node);
  return true;
}

export const selectionTool: CanvasToolType = {
  type: "select",
  cursor: "default",
};

/** Agent gestures are transient and are owned by the renderer capture controller. */
export const agentTool: CanvasToolType = {
  type: "agent",
  cursor: "cell",
};
