import { MoveTextCommand, type Command } from "../editor/commands.js";
import type { Point } from "../canvas/geometry.js";
import type { TextNode } from "../document/model.js";
import {
  hitTestLabels,
  LABEL_FONT,
  LABEL_FONT_SIZE,
  measureTextBounds,
} from "./text-layout.js";

export const TEXT_BOX_MIN_CONTENT_WIDTH_SCREEN = 16;
export const TEXT_BOX_PADDING_SCREEN = 4;
export const TEXT_BOX_BORDER_SCREEN = 1;
export const TEXT_BOX_OUTLINE_SCREEN = 2;
export const TEXT_BOX_RADIUS_SCREEN = 2;
export const TEXT_BOX_BORDER_COLOR = "#2563eb";
export const TEXT_BOX_OUTLINE_COLOR = "rgba(37, 99, 235, 0.22)";
export const TEXT_BOX_BACKGROUND_COLOR = "#ffffff";
export const LABEL_TEXT_COLOR = "#111827";

export interface ObjectBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly contentWidth: number;
}

export interface CanvasObjectType {
  readonly type: TextNode["type"];
  applyStyle(context: CanvasRenderingContext2D): void;
  draw(context: CanvasRenderingContext2D, node: Readonly<TextNode>): void;
  measureBox(
    node: Pick<TextNode, "x" | "y" | "text">,
    scale: number,
  ): ObjectBox;
  drawSelection(context: CanvasRenderingContext2D, node: Readonly<TextNode>, scale: number): void;
  hitTest(
    nodes: readonly TextNode[],
    point: Point,
    selectedId: string | undefined,
    scale: number,
  ): TextNode | undefined;
  createMoveCommand(id: string, x: number, y: number): Command;
}

export const textObject: CanvasObjectType = {
  type: "text",

  applyStyle(context) {
    context.font = LABEL_FONT;
    context.fontKerning = "normal";
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    context.fillStyle = LABEL_TEXT_COLOR;
  },

  draw(context, node) {
    this.applyStyle(context);
    const bounds = measureTextBounds(context, node);
    context.fillText(node.text, node.x, bounds.baseline);
  },

  measureBox(node, scale) {
    const context = getMeasurementContext();
    const border = TEXT_BOX_BORDER_SCREEN / scale;
    const padding = TEXT_BOX_PADDING_SCREEN / scale;
    const measured = context.measureText(node.text || " ").width;
    const contentWidth = Math.max(TEXT_BOX_MIN_CONTENT_WIDTH_SCREEN / scale, measured);
    return {
      left: node.x - padding - border,
      top: node.y - padding - border,
      right: node.x + contentWidth + padding + border,
      bottom: node.y + LABEL_FONT_SIZE + padding + border,
      contentWidth,
    };
  },

  drawSelection(context, node, scale) {
    const bounds = this.measureBox(node, scale);
    const radius = TEXT_BOX_RADIUS_SCREEN / scale;
    context.save();
    context.beginPath();
    context.roundRect(
      bounds.left,
      bounds.top,
      bounds.right - bounds.left,
      bounds.bottom - bounds.top,
      radius,
    );
    context.fillStyle = TEXT_BOX_BACKGROUND_COLOR;
    context.fill();
    context.strokeStyle = TEXT_BOX_OUTLINE_COLOR;
    context.lineWidth = TEXT_BOX_OUTLINE_SCREEN * 2 / scale;
    context.stroke();
    context.strokeStyle = TEXT_BOX_BORDER_COLOR;
    context.lineWidth = TEXT_BOX_BORDER_SCREEN / scale;
    context.stroke();
    this.draw(context, node);
    context.restore();
  },

  hitTest(nodes, point, selectedId, scale) {
    const context = getMeasurementContext();
    const directHit = hitTestLabels(context, nodes, point);
    if (directHit !== undefined || selectedId === undefined) {
      return directHit;
    }
    const selected = nodes.find((node) => node.id === selectedId);
    if (selected === undefined) {
      return undefined;
    }
    const bounds = this.measureBox(selected, scale);
    const outline = TEXT_BOX_OUTLINE_SCREEN / scale;
    return point.x >= bounds.left - outline &&
      point.x <= bounds.right + outline &&
      point.y >= bounds.top - outline &&
      point.y <= bounds.bottom + outline
      ? selected
      : undefined;
  },

  createMoveCommand(id, x, y) {
    return new MoveTextCommand(id, x, y);
  },
};

export const OBJECT_TYPES: Record<TextNode["type"], CanvasObjectType> = {
  text: textObject,
};

export function objectTypeFor(node: Pick<TextNode, "type">): CanvasObjectType {
  return OBJECT_TYPES[node.type];
}

let measurementContext: CanvasRenderingContext2D | undefined;

function getMeasurementContext(): CanvasRenderingContext2D {
  if (measurementContext === undefined) {
    const context = document.createElement("canvas").getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D is not available for text measurement");
    }
    context.font = LABEL_FONT;
    measurementContext = context;
  }
  return measurementContext;
}

