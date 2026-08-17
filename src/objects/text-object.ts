import { MoveObjectCommand } from "../editor/object-commands.js";
import type { Point } from "../canvas/geometry.js";
import type { TextNode } from "../document/model.js";
import type { CanvasObjectType, ObjectBox } from "./canvas-object.js";
import { textTool } from "./text-tool.js";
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
export const TEXT_RESIZE_HANDLE_SIZE_SCREEN = 10;
/** Invisible margin around each text box that makes pointer selection forgiving. */
export const TEXT_BOX_HIT_SLOP_SCREEN = 12;

export interface ObjectBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
}

export interface TextCanvasObjectType extends CanvasObjectType<TextNode> {
  readonly type: TextNode["type"];
  applyStyle(context: CanvasRenderingContext2D): void;
  measureBox(
    node: Pick<TextNode, "x" | "y" | "text" | "scale">,
    scale: number,
  ): ObjectBox;
  /** Backward-compatible text-list hit test. */
  hitTest(
    nodes: readonly TextNode[],
    point: Point,
    selectedId: string | undefined,
    scale: number,
  ): TextNode | undefined;
}

export const textObject: TextCanvasObjectType = {
  type: "text",
  tool: textTool,

  applyStyle(context) {
    context.font = LABEL_FONT;
    context.fontKerning = "normal";
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    context.fillStyle = LABEL_TEXT_COLOR;
  },

  draw(context, node) {
    const scale = node.scale ?? 1;
    context.save();
    context.translate(node.x, node.y);
    context.scale(scale, scale);
    this.applyStyle(context);
    const bounds = measureTextBounds(context, { x: 0, y: 0, text: node.text });
    context.fillText(node.text, 0, bounds.baseline);
    context.restore();
  },

  measureBox(node, scale) {
    const context = getMeasurementContext();
    const border = TEXT_BOX_BORDER_SCREEN / scale;
    const padding = TEXT_BOX_PADDING_SCREEN / scale;
    const measured = context.measureText(node.text || " ").width;
    const objectScale = node.scale ?? 1;
    const contentWidth = Math.max(TEXT_BOX_MIN_CONTENT_WIDTH_SCREEN / scale, measured * objectScale);
    const contentHeight = LABEL_FONT_SIZE * objectScale;
    return {
      left: node.x - padding - border,
      top: node.y - padding - border,
      right: node.x + contentWidth + padding + border,
      bottom: node.y + contentHeight + padding + border,
      contentWidth,
      contentHeight,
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
    const handleSize = TEXT_RESIZE_HANDLE_SIZE_SCREEN / scale;
    context.fillStyle = TEXT_BOX_BACKGROUND_COLOR;
    context.fillRect(
      bounds.right - handleSize / 2,
      bounds.bottom - handleSize / 2,
      handleSize,
      handleSize,
    );
    context.strokeStyle = TEXT_BOX_BORDER_COLOR;
    context.lineWidth = TEXT_BOX_BORDER_SCREEN / scale;
    context.strokeRect(
      bounds.right - handleSize / 2,
      bounds.bottom - handleSize / 2,
      handleSize,
      handleSize,
    );
    context.restore();
  },

  hitTest(nodes, point, _selectedId, scale) {
    const context = getMeasurementContext();
    const directHit = hitTestLabels(context, nodes, point);
    if (directHit !== undefined) {
      return directHit;
    }

    // Glyph bounds can be only a few pixels tall when the page is zoomed out.
    // Search every label's padded box with a fixed screen-space margin so the
    // interaction target remains comfortable at every viewport scale.
    const hitSlop = TEXT_BOX_HIT_SLOP_SCREEN / scale;
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index];
      if (node === undefined) {
        continue;
      }
      const bounds = this.measureBox(node, scale);
      if (
        point.x >= bounds.left - hitSlop &&
        point.x <= bounds.right + hitSlop &&
        point.y >= bounds.top - hitSlop &&
        point.y <= bounds.bottom + hitSlop
      ) {
        return node;
      }
    }
    return undefined;
  },

  hitTestNode(node, point, selected, scale) {
    const bounds = selected
      ? this.measureBox(node, scale)
      : measureTextBounds(getMeasurementContext(), node);
    const outline = selected ? TEXT_BOX_OUTLINE_SCREEN / scale : 0;
    return point.x >= bounds.left - outline && point.x <= bounds.right + outline &&
      point.y >= bounds.top - outline && point.y <= bounds.bottom + outline;
  },

  createMoveCommand(id, x, y) {
    return new MoveObjectCommand(id, x, y);
  },

  hitResizeHandle(node, point, scale) {
    const bounds = this.measureBox(node, scale);
    const hitSize = Math.max(TEXT_RESIZE_HANDLE_SIZE_SCREEN, 16) / scale;
    return Math.abs(point.x - bounds.right) <= hitSize / 2 &&
      Math.abs(point.y - bounds.bottom) <= hitSize / 2;
  },
};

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
