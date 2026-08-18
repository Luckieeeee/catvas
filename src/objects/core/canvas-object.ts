import type { Point } from "../../canvas/geometry.js";
import type { Command } from "../../editor/commands/command.js";
import { MoveObjectCommand } from "../../editor/commands/object-commands.js";
import type { CanvasNode, StrokeNode, TextNode } from "../../document/model.js";
import { strokeObject } from "../stroke/stroke-object.js";
import { textObject } from "../text/text-object.js";
import type { CanvasTool, CanvasToolType } from "./canvas-tool.js";

export interface ObjectBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly contentWidth: number;
}

/** Type-specific drawing and geometry; transforms stay on the shared object path. */
export interface CanvasObjectType<TNode extends CanvasNode = CanvasNode> {
  readonly type: TNode["type"];
  readonly tool: CanvasToolType<TNode>;
  draw(context: CanvasRenderingContext2D, node: Readonly<TNode>): void;
  measureBox(node: Readonly<TNode>, viewportScale: number): ObjectBox;
  drawSelection(
    context: CanvasRenderingContext2D,
    node: Readonly<TNode>,
    viewportScale: number,
  ): void;
  hitTestNode(
    node: Readonly<TNode>,
    point: Point,
    selected: boolean,
    viewportScale: number,
  ): boolean;
  hitResizeHandle(node: Readonly<TNode>, point: Point, viewportScale: number): boolean;
  createMoveCommand(id: string, x: number, y: number): Command;
}

const OBJECT_TYPES: {
  readonly text: CanvasObjectType<TextNode>;
  readonly stroke: CanvasObjectType<StrokeNode>;
} = {
  text: textObject,
  stroke: strokeObject,
};

export function objectTypeFor(node: Pick<CanvasNode, "type">): CanvasObjectType<CanvasNode> {
  return OBJECT_TYPES[node.type] as unknown as CanvasObjectType<CanvasNode>;
}

export function canvasToolFor(type: CanvasTool | string): CanvasToolType {
  const objectType = OBJECT_TYPES[type as CanvasTool];
  if (objectType === undefined) {
    throw new RangeError(`Unknown canvas tool ${JSON.stringify(type)}`);
  }
  return objectType.tool as CanvasToolType;
}

/** Hit-tests mixed objects in reverse paint order, then the selected object's outline. */
export function hitTestObjects(
  nodes: readonly CanvasNode[],
  point: Point,
  selectedId: string | undefined,
  viewportScale: number,
): CanvasNode | undefined {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node !== undefined && objectTypeFor(node).hitTestNode(node, point, false, viewportScale)) {
      return node;
    }
  }
  if (selectedId === undefined) return undefined;
  const selected = nodes.find((node) => node.id === selectedId);
  return selected !== undefined &&
      objectTypeFor(selected).hitTestNode(selected, point, true, viewportScale)
    ? selected : undefined;
}

export function defaultMoveCommand(id: string, x: number, y: number): Command {
  return new MoveObjectCommand(id, x, y);
}
