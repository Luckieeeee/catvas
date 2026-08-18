import { MoveObjectCommand } from "../../editor/commands/object-commands.js";
import type { Point } from "../../canvas/geometry.js";
import type { TextNode } from "../../document/model.js";
import type { CanvasObjectType, ObjectBox } from "../core/canvas-object.js";
import {
  drawSelectionBox,
  hitTestSelectionHandle,
  isPointInSelectionBounds,
  SELECTION_BACKGROUND_COLOR,
  SELECTION_BORDER_COLOR,
  SELECTION_BORDER_SCREEN,
  SELECTION_OUTLINE_COLOR,
  SELECTION_OUTLINE_SCREEN,
  SELECTION_PADDING_SCREEN,
  SELECTION_RESIZE_HANDLE_SIZE_SCREEN,
} from "../core/selection-presentation.js";
import { textTool } from "./text-tool.js";
import {
  hitTestLabels,
  LABEL_FONT,
  LABEL_FONT_SIZE,
  measureTextBounds,
} from "./text-layout.js";

export const TEXT_BOX_MIN_CONTENT_WIDTH_SCREEN = 16;
export const TEXT_BOX_PADDING_SCREEN = SELECTION_PADDING_SCREEN;
export const TEXT_BOX_BORDER_SCREEN = SELECTION_BORDER_SCREEN;
export const TEXT_BOX_OUTLINE_SCREEN = SELECTION_OUTLINE_SCREEN;
export const TEXT_BOX_RADIUS_SCREEN = 2;
export const TEXT_BOX_BORDER_COLOR = SELECTION_BORDER_COLOR;
export const TEXT_BOX_OUTLINE_COLOR = SELECTION_OUTLINE_COLOR;
export const TEXT_BOX_BACKGROUND_COLOR = SELECTION_BACKGROUND_COLOR;
export const LABEL_TEXT_COLOR = "#111827";
export const TEXT_RESIZE_HANDLE_SIZE_SCREEN = SELECTION_RESIZE_HANDLE_SIZE_SCREEN;
/** Invisible margin around each text box that makes pointer selection forgiving. */
export const TEXT_BOX_HIT_SLOP_SCREEN = 12;

interface TextObjectBox extends ObjectBox {
  readonly contentHeight: number;
}

export interface TextCanvasObjectType extends CanvasObjectType<TextNode> {
  applyStyle(context: CanvasRenderingContext2D): void;
  measureBox(
    node: Pick<TextNode, "x" | "y" | "text" | "scale">,
    scale: number,
  ): TextObjectBox;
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
    drawSelectionBox(context, bounds, scale, {
      fill: true,
      radiusScreen: TEXT_BOX_RADIUS_SCREEN,
      drawContent: () => this.draw(context, node),
    });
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
      if (isPointInSelectionBounds(point, bounds, hitSlop)) {
        return node;
      }
    }
    return undefined;
  },

  hitTestNode(node, point, _selected, scale) {
    const bounds = this.measureBox(node, scale);
    const hitSlop = TEXT_BOX_HIT_SLOP_SCREEN / scale;
    return isPointInSelectionBounds(point, bounds, hitSlop);
  },

  createMoveCommand(id, x, y) {
    return new MoveObjectCommand(id, x, y);
  },

  hitResizeHandle(node, point, scale) {
    return hitTestSelectionHandle(this.measureBox(node, scale), point, scale);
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
