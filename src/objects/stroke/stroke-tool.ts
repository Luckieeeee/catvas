import type { CanvasTransform, Point } from "../../canvas/geometry.js";
import {
  DEFAULT_STROKE_COLOR,
  DEFAULT_STROKE_WIDTH,
  type StrokeNode,
  type StrokePoint,
} from "../../document/model.js";
import { AddStrokeCommand } from "../../editor/commands/stroke-commands.js";
import type { TextCanvasEditor } from "../../editor/editor-controller.js";
import type { CanvasDrawSession, CanvasToolType } from "../core/canvas-tool.js";

class StrokeDrawSession implements CanvasDrawSession<StrokeNode> {
  readonly node: StrokeNode;
  readonly selectOnCommit = false;

  constructor(point: Point) {
    this.node = {
      id: "stroke-draft",
      type: "stroke",
      x: point.x,
      y: point.y,
      points: [{ x: 0, y: 0 }],
      width: DEFAULT_STROKE_WIDTH,
      color: DEFAULT_STROKE_COLOR,
    };
  }

  update(point: Point, transform: CanvasTransform): boolean {
    const next: StrokePoint = {
      x: clamp(point.x, 0, transform.pageWidth) - this.node.x,
      y: clamp(point.y, 0, transform.pageHeight) - this.node.y,
    };
    const previous = this.node.points.at(-1);
    if (
      previous !== undefined &&
      Math.hypot(next.x - previous.x, next.y - previous.y) < 1 / transform.scale
    ) {
      return false;
    }
    (this.node.points as StrokePoint[]).push(next);
    return true;
  }

  commit(controller: TextCanvasEditor): string | undefined {
    const minimumX = Math.min(...this.node.points.map((point) => point.x));
    const minimumY = Math.min(...this.node.points.map((point) => point.y));
    const command = new AddStrokeCommand({
      x: this.node.x + minimumX,
      y: this.node.y + minimumY,
      points: this.node.points.map((point) => ({
        ...point,
        x: point.x - minimumX,
        y: point.y - minimumY,
      })),
      width: this.node.width,
      color: this.node.color,
    });
    controller.execute(command);
    return command.nodeId;
  }
}

export const strokeTool: CanvasToolType<StrokeNode> = {
  type: "stroke",
  cursor: "crosshair",
  beginDraw: (point) => new StrokeDrawSession(point),
};

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
