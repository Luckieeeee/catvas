import {
  type CanvasNodeBase,
  type CanvasNodeDefinition,
  fail,
  isRecord,
  validateFiniteNumber,
} from "./canvas-node.js";

/** A point relative to a stroke node's x/y anchor. */
export interface StrokePoint {
  readonly x: number;
  readonly y: number;
  /** Optional pointer pressure, from 0 through 1. */
  readonly pressure?: number;
}

/** Vector brush data that can be translated and uniformly scaled like text. */
export interface StrokeNode extends CanvasNodeBase {
  readonly type: "stroke";
  readonly points: readonly StrokePoint[];
  readonly width: number;
  readonly color: string;
}

export interface NewStrokeNode {
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly points: readonly StrokePoint[];
  readonly width?: number;
  readonly color?: string;
  readonly scale?: number;
}

export const MIN_STROKE_WIDTH = 0.5;
export const MAX_STROKE_WIDTH = 256;
export const DEFAULT_STROKE_WIDTH = 18;
export const DEFAULT_STROKE_COLOR = "#111827";

export const strokeNodeDefinition: CanvasNodeDefinition<StrokeNode> = {
  type: "stroke",
  validate(node, path) {
    if (!Array.isArray(node.points) || node.points.length === 0) {
      fail(`${path}.points`, "must be a non-empty array");
    }
    for (let index = 0; index < node.points.length; index += 1) {
      const point = node.points[index];
      const pointPath = `${path}.points[${index}]`;
      if (!isRecord(point)) fail(pointPath, "must be an object");
      validateFiniteNumber(point.x, `${pointPath}.x`);
      validateFiniteNumber(point.y, `${pointPath}.y`);
      if (point.pressure !== undefined) {
        validateFiniteNumber(point.pressure, `${pointPath}.pressure`, 0, 1);
      }
    }
    validateFiniteNumber(node.width, `${path}.width`, MIN_STROKE_WIDTH, MAX_STROKE_WIDTH);
    if (typeof node.color !== "string" || node.color.trim().length === 0) {
      fail(`${path}.color`, "must be a non-empty string");
    }
  },
  copy: (node) => ({ ...node, points: node.points.map((point) => ({ ...point })) }),
  equals: (left, right) =>
    left.width === right.width && left.color === right.color &&
    left.points.length === right.points.length && left.points.every((point, index) => {
      const other = right.points[index];
      return other !== undefined && point.x === other.x && point.y === other.y &&
        point.pressure === other.pressure;
    }),
  isEmpty: (node) => node.points.length === 0,
};