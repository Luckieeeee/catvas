import type { Point } from "../../canvas/geometry.js";
import { MoveObjectCommand } from "../../editor/commands/object-commands.js";
import type { StrokeNode, StrokePoint } from "../../document/model.js";
import type { CanvasObjectType, ObjectBox } from "../core/canvas-object.js";
import {
  drawSelectionBox,
  hitTestSelectionHandle,
  SELECTION_BORDER_SCREEN,
  SELECTION_PADDING_SCREEN,
} from "../core/selection-presentation.js";
import { strokeTool } from "./stroke-tool.js";

export const STROKE_HIT_TOLERANCE_SCREEN = 8;

export const strokeObject: CanvasObjectType<StrokeNode> = {
  type: "stroke",
  tool: strokeTool,

  draw(context, node) {
    drawStroke(context, node);
  },

  measureBox(node, viewportScale) {
    const objectScale = node.scale ?? 1;
    const padding = (SELECTION_PADDING_SCREEN + SELECTION_BORDER_SCREEN) / viewportScale;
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
    drawSelectionBox(context, this.measureBox(node, viewportScale), viewportScale);
  },

  hitTestNode(node, point, _selected, viewportScale) {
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
    return hitTestSelectionHandle(
      this.measureBox(node, viewportScale),
      point,
      viewportScale,
    );
  },

  createMoveCommand(id, x, y) {
    return new MoveObjectCommand(id, x, y);
  },
};

export function drawStroke(context: CanvasRenderingContext2D, node: Readonly<StrokeNode>): void {
  if (node.points.length === 0) return;
  const scale = node.scale ?? 1;
  context.save();
  context.translate(node.x, node.y);
  context.scale(scale, scale);
  context.fillStyle = node.color;
  context.strokeStyle = node.color;
  context.lineWidth = node.width;
  context.lineCap = "round";
  context.lineJoin = "round";
  traceStrokePath(context, node.points, node.width / 2);
  context.restore();
}

export function traceStrokePath(
  context: CanvasRenderingContext2D,
  points: readonly Point[],
  dotRadius: number,
  close = false,
): void {
  const first = points[0];
  if (first === undefined) return;
  context.beginPath();
  if (points.length === 1) {
    context.arc(first.x, first.y, dotRadius, 0, Math.PI * 2);
    context.fill();
    return;
  }
  context.moveTo(first.x, first.y);
  for (const point of points.slice(1)) context.lineTo(point.x, point.y);
  if (close) context.closePath();
  context.stroke();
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
