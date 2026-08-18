import type { Point } from "../../canvas/geometry.js";
import { MoveObjectCommand } from "../../editor/commands/object-commands.js";
import type { StrokeNode, StrokePoint } from "../../document/model.js";
import type { CanvasObjectType, ObjectBox } from "../core/canvas-object.js";
import { strokeTool } from "./stroke-tool.js";
import {
  TEXT_BOX_BACKGROUND_COLOR,
  TEXT_BOX_BORDER_COLOR,
  TEXT_BOX_BORDER_SCREEN,
  TEXT_BOX_OUTLINE_COLOR,
  TEXT_BOX_OUTLINE_SCREEN,
  TEXT_BOX_PADDING_SCREEN,
  TEXT_RESIZE_HANDLE_SIZE_SCREEN,
} from "../text/text-object.js";

export const STROKE_HIT_TOLERANCE_SCREEN = 8;

export const strokeObject: CanvasObjectType<StrokeNode> = {
  type: "stroke",
  tool: strokeTool,

  draw(context, node) {
    drawStroke(context, node);
  },

  measureBox(node, viewportScale) {
    const objectScale = node.scale ?? 1;
    const padding = (TEXT_BOX_PADDING_SCREEN + TEXT_BOX_BORDER_SCREEN) / viewportScale;
    let minimumX = 0;
    let minimumY = 0;
    let maximumX = 0;
    let maximumY = 0;
    for (const point of node.points) {
      minimumX = Math.min(minimumX, point.x * objectScale);
      minimumY = Math.min(minimumY, point.y * objectScale);
      maximumX = Math.max(maximumX, point.x * objectScale);
      maximumY = Math.max(maximumY, point.y * objectScale);
    }
    const radius = node.width * objectScale / 2;
    const left = node.x + minimumX - radius - padding;
    const top = node.y + minimumY - radius - padding;
    const right = node.x + maximumX + radius + padding;
    const bottom = node.y + maximumY + radius + padding;
    return { left, top, right, bottom, contentWidth: right - left };
  },

  drawSelection(context, node, viewportScale) {
    const bounds = this.measureBox(node, viewportScale);
    context.save();
    context.strokeStyle = TEXT_BOX_OUTLINE_COLOR;
    context.lineWidth = TEXT_BOX_OUTLINE_SCREEN * 2 / viewportScale;
    context.strokeRect(bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top);
    context.strokeStyle = TEXT_BOX_BORDER_COLOR;
    context.lineWidth = TEXT_BOX_BORDER_SCREEN / viewportScale;
    context.strokeRect(bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top);
    const handleSize = TEXT_RESIZE_HANDLE_SIZE_SCREEN / viewportScale;
    context.fillStyle = TEXT_BOX_BACKGROUND_COLOR;
    context.fillRect(bounds.right - handleSize / 2, bounds.bottom - handleSize / 2, handleSize, handleSize);
    context.strokeStyle = TEXT_BOX_BORDER_COLOR;
    context.strokeRect(bounds.right - handleSize / 2, bounds.bottom - handleSize / 2, handleSize, handleSize);
    context.restore();
  },

  hitTestNode(node, point, selected, viewportScale) {
    if (selected) {
      const bounds = this.measureBox(node, viewportScale);
      const outline = TEXT_BOX_OUTLINE_SCREEN / viewportScale;
      if (
        point.x >= bounds.left - outline && point.x <= bounds.right + outline &&
        point.y >= bounds.top - outline && point.y <= bounds.bottom + outline
      ) return true;
    }
    const scale = node.scale ?? 1;
    const local = { x: (point.x - node.x) / scale, y: (point.y - node.y) / scale };
    const tolerance = node.width / 2 + STROKE_HIT_TOLERANCE_SCREEN / (viewportScale * scale);
    if (node.points.length === 1) {
      const only = node.points[0];
      return only !== undefined && Math.hypot(local.x - only.x, local.y - only.y) <= tolerance;
    }
    for (let index = 1; index < node.points.length; index += 1) {
      const start = node.points[index - 1];
      const end = node.points[index];
      if (start !== undefined && end !== undefined && distanceToSegment(local, start, end) <= tolerance) {
        return true;
      }
    }
    return false;
  },

  hitResizeHandle(node, point, viewportScale) {
    const bounds = this.measureBox(node, viewportScale);
    const hitSize = Math.max(TEXT_RESIZE_HANDLE_SIZE_SCREEN, 16) / viewportScale;
    return Math.abs(point.x - bounds.right) <= hitSize / 2 &&
      Math.abs(point.y - bounds.bottom) <= hitSize / 2;
  },

  createMoveCommand(id, x, y) {
    return new MoveObjectCommand(id, x, y);
  },
};

export function drawStroke(context: CanvasRenderingContext2D, node: Readonly<StrokeNode>): void {
  const first = node.points[0];
  if (first === undefined) return;
  const scale = node.scale ?? 1;
  context.save();
  context.translate(node.x, node.y);
  context.scale(scale, scale);
  context.fillStyle = node.color;
  context.strokeStyle = node.color;
  context.lineWidth = node.width;
  context.lineCap = "round";
  context.lineJoin = "round";
  if (node.points.length === 1) {
    context.beginPath();
    context.arc(first.x, first.y, node.width / 2, 0, Math.PI * 2);
    context.fill();
  } else {
    context.beginPath();
    context.moveTo(first.x, first.y);
    for (let index = 1; index < node.points.length; index += 1) {
      const point = node.points[index];
      if (point !== undefined) context.lineTo(point.x, point.y);
    }
    context.stroke();
  }
  context.restore();
}

function distanceToSegment(point: Point, start: StrokePoint, end: StrokePoint): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) return Math.hypot(point.x - start.x, point.y - start.y);
  const amount = Math.max(0, Math.min(1,
    ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy),
  ));
  return Math.hypot(point.x - (start.x + amount * dx), point.y - (start.y + amount * dy));
}
