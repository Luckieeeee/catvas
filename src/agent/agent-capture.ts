import { clamp, type Point } from "../canvas/geometry.js";
import type { CanvasNode, RuntimeDocumentSnapshot } from "../document/model.js";
import type { CanvasTextDocument } from "../document/model.js";
import type { CanvasOperation, CanvasOperationsMessage } from "./canvas-operation.js";
import {
  boundsIntersect,
  type SelectionBounds,
} from "../objects/core/canvas-object.js";
import { isPointInSelectionBounds } from "../objects/core/selection-presentation.js";

export type AgentCommand = "question";

export interface AgentAnnotationVector {
  readonly points: readonly Point[];
}

export interface AgentCaptureImage {
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
}

export interface AgentCapture {
  /** Stable ID shared by every event in this editing run. */
  readonly runId: string;
  /** Exact committed document on which streamed operations must be based. */
  readonly canvasSnapshot: Readonly<CanvasTextDocument>;
  /** Runtime-only optimistic concurrency metadata; never persisted in document JSON. */
  readonly runtimeSnapshot: RuntimeDocumentSnapshot;
  readonly lasso: {
    /** A simplified, closed page-space polygon. */
    readonly polygon: readonly Point[];
    readonly bounds: SelectionBounds;
  };
  /** Detached nodes in their original document order. */
  readonly selectedNodes: readonly CanvasNode[];
  /** Complete text from every selected text node, including partial visual hits. */
  readonly plainText: string;
  readonly annotations: readonly AgentAnnotationVector[];
  readonly recognizedCommand: AgentCommand | undefined;
  readonly suggestedResponseAnchor: Point;
  readonly croppedPng: AgentCaptureImage;
}

export type AgentRunState =
  | "idle"
  | "capturing"
  | "thinking"
  | "streaming"
  | "review"
  | "failed";

export interface AgentCaptureResponder {
  /** Appends a streamed text fragment to the add-only preview. */
  appendText(delta: string): void;
  /** Validates and previews one versioned operation message atomically. */
  applyOperations(message: CanvasOperationsMessage | readonly CanvasOperation[]): void;
  /** Finishes the response. A final full text value may replace streamed text. */
  complete(text?: string): void;
  /** Completes an operation run and exposes its patch for review. */
  completeOperations(): void;
  /** Presents a recoverable inline failure state. */
  fail(message?: string): void;
  /** Handles cancellation reported by the remote agent. */
  cancelled(message?: string): void;
  /** Registers the transport callback used by the inline Stop action. */
  onStopRequested(handler: () => void | Promise<void>): void;
  /** Registers a transport callback for recoverable optimistic concurrency conflicts. */
  onConflicts?(handler: (result: import("./canvas-operation.js").CanvasOperationApplyResult) => void | Promise<void>): void;
}

export interface AgentResponsePlacement {
  readonly x: number;
  readonly y: number;
  readonly direction: "right" | "left" | "below" | "clamped";
}

/** Places a response beside its annotation, preferring right, then left, then below. */
export function placeAgentResponse(
  annotation: SelectionBounds,
  responseWidth: number,
  responseHeight: number,
  pageWidth: number,
  pageHeight: number,
  gap = 64,
  margin = 24,
): AgentResponsePlacement {
  const width = Math.max(0, responseWidth);
  const height = Math.max(0, responseHeight);
  const top = clamp(annotation.top, margin, Math.max(margin, pageHeight - height - margin));
  const right = annotation.right + gap;
  if (right + width <= pageWidth - margin) return { x: right, y: top, direction: "right" };

  const left = annotation.left - gap - width;
  if (left >= margin) return { x: left, y: top, direction: "left" };

  const below = annotation.bottom + gap;
  const belowX = clamp(annotation.left, margin, Math.max(margin, pageWidth - width - margin));
  if (below + height <= pageHeight - margin) {
    return { x: belowX, y: below, direction: "below" };
  }

  return {
    x: clamp(right, margin, Math.max(margin, pageWidth - width - margin)),
    y: clamp(annotation.top, margin, Math.max(margin, pageHeight - height - margin)),
    direction: "clamped",
  };
}

export function simplifyAgentGesture(
  points: readonly Point[],
  tolerance: number,
  close = false,
): Point[] {
  if (points.length === 0) return [];
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError("tolerance must be a finite, non-negative number");
  }
  const distinct = points.filter((point, index) => {
    const previous = points[index - 1];
    return previous === undefined || point.x !== previous.x || point.y !== previous.y;
  });
  const simplified = distinct.length <= 2 ? [...distinct] : ramerDouglasPeucker(distinct, tolerance);
  if (close && simplified.length > 0) {
    const first = simplified[0];
    const last = simplified.at(-1);
    if (first !== undefined && last !== undefined && (first.x !== last.x || first.y !== last.y)) {
      simplified.push({ ...first });
    }
  }
  return simplified;
}

export function boundsForPoints(points: readonly Point[]): SelectionBounds | undefined {
  const first = points[0];
  if (first === undefined) return undefined;
  let left = first.x;
  let top = first.y;
  let right = first.x;
  let bottom = first.y;
  for (const point of points.slice(1)) {
    left = Math.min(left, point.x);
    top = Math.min(top, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  return { left, top, right, bottom };
}

/** True when a polygon contains or crosses any part of an axis-aligned visual box. */
export function polygonIntersectsBounds(
  polygon: readonly Point[],
  bounds: SelectionBounds,
): boolean {
  if (polygon.length < 3) return false;
  const polygonBounds = boundsForPoints(polygon);
  if (polygonBounds === undefined || !boundsIntersect(polygonBounds, bounds)) return false;

  if (polygon.some((point) => isPointInSelectionBounds(point, bounds))) return true;
  const corners: Point[] = [
    { x: bounds.left, y: bounds.top },
    { x: bounds.right, y: bounds.top },
    { x: bounds.right, y: bounds.bottom },
    { x: bounds.left, y: bounds.bottom },
  ];
  if (corners.some((point) => pointInPolygon(point, polygon))) return true;

  const rectangleEdges = corners.map((point, index) => [
    point,
    corners[(index + 1) % corners.length] as Point,
  ] as const);
  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index];
    const end = polygon[(index + 1) % polygon.length];
    if (start === undefined || end === undefined) continue;
    if (rectangleEdges.some(([left, right]) => segmentsIntersect(start, end, left, right))) {
      return true;
    }
  }
  return false;
}

export function plainTextForAgentNodes(nodes: readonly Readonly<CanvasNode>[]): string {
  const text: string[] = [];
  for (const node of nodes) {
    if (node.type === "text") text.push(node.text);
  }
  return text.join("\n");
}

export function suggestedAgentResponseAnchor(
  bounds: SelectionBounds,
  pageWidth: number,
  pageHeight: number,
  gap = 48,
): Point {
  const preferred = { x: bounds.right + gap, y: bounds.top };
  if (preferred.x <= pageWidth - gap) return preferred;
  if (bounds.bottom + gap <= pageHeight - gap) {
    return { x: bounds.left, y: bounds.bottom + gap };
  }
  return {
    x: Math.max(gap, bounds.left - gap),
    y: Math.max(gap, bounds.top - gap),
  };
}

export interface AgentGestureTemplate {
  readonly command: AgentCommand;
  readonly strokes: readonly (readonly Point[])[];
}

/** Normalized templates for the usual continuous and stem-plus-dot question marks. */
export const AGENT_GESTURE_TEMPLATES: readonly AgentGestureTemplate[] = [
  {
    command: "question",
    strokes: [[
      { x: 0.08, y: 0.22 }, { x: 0.28, y: 0.04 }, { x: 0.58, y: 0 },
      { x: 0.86, y: 0.12 }, { x: 1, y: 0.34 }, { x: 0.88, y: 0.55 },
      { x: 0.62, y: 0.66 }, { x: 0.51, y: 0.82 }, { x: 0.5, y: 1 },
    ]],
  },
  {
    command: "question",
    strokes: [
      [
        { x: 0.08, y: 0.22 }, { x: 0.28, y: 0.04 }, { x: 0.58, y: 0 },
        { x: 0.86, y: 0.12 }, { x: 1, y: 0.34 }, { x: 0.88, y: 0.55 },
        { x: 0.62, y: 0.66 }, { x: 0.51, y: 0.82 },
      ],
      [{ x: 0.5, y: 1 }, { x: 0.51, y: 1 }],
    ],
  },
] as const;

export function recognizeAgentCommand(
  strokes: readonly AgentAnnotationVector[],
): AgentCommand | undefined {
  const drawable = strokes
    .map((stroke) => stroke.points)
    .filter((points) => points.length > 0);
  if (drawable.length < 1 || drawable.length > 2) return undefined;
  const normalized = normalizeStrokes(drawable);
  let bestDistance = Number.POSITIVE_INFINITY;
  let best: AgentCommand | undefined;
  for (const template of AGENT_GESTURE_TEMPLATES) {
    if (template.strokes.length !== normalized.length) continue;
    const candidate = normalizeStrokes(template.strokes);
    const distance = candidate.reduce((total, stroke, index) => {
      const actual = normalized[index];
      return total + (actual === undefined ? 1 : pathDistance(actual, stroke));
    }, 0) / candidate.length;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = template.command;
    }
  }
  return bestDistance <= 0.25 ? best : undefined;
}

function normalizeStrokes(strokes: readonly (readonly Point[])[]): Point[][] {
  const sampled = strokes.map((stroke) => resample(stroke, 24));
  const bounds = boundsForPoints(sampled.flat());
  if (bounds === undefined) return sampled;
  const width = Math.max(1e-9, bounds.right - bounds.left);
  const height = Math.max(1e-9, bounds.bottom - bounds.top);
  return sampled.map((stroke) => stroke.map((point) => ({
    x: (point.x - bounds.left) / width,
    y: (point.y - bounds.top) / height,
  })));
}

function resample(points: readonly Point[], count: number): Point[] {
  const first = points[0];
  if (first === undefined) return [];
  if (points.length === 1) return Array.from({ length: count }, () => ({ ...first }));
  const lengths = [0];
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1] as Point;
    const end = points[index] as Point;
    lengths.push((lengths.at(-1) ?? 0) + Math.hypot(end.x - start.x, end.y - start.y));
  }
  const total = lengths.at(-1) ?? 0;
  if (total === 0) return Array.from({ length: count }, () => ({ ...first }));
  const result: Point[] = [];
  let segment = 1;
  for (let sample = 0; sample < count; sample += 1) {
    const target = total * sample / (count - 1);
    while (segment < lengths.length - 1 && (lengths[segment] ?? 0) < target) segment += 1;
    const start = points[segment - 1] as Point;
    const end = points[segment] as Point;
    const before = lengths[segment - 1] ?? 0;
    const after = lengths[segment] ?? before;
    const amount = after === before ? 0 : (target - before) / (after - before);
    result.push({ x: start.x + (end.x - start.x) * amount, y: start.y + (end.y - start.y) * amount });
  }
  return result;
}

function pathDistance(left: readonly Point[], right: readonly Point[]): number {
  const count = Math.min(left.length, right.length);
  if (count === 0) return 1;
  let distance = 0;
  for (let index = 0; index < count; index += 1) {
    const a = left[index] as Point;
    const b = right[index] as Point;
    distance += Math.hypot(a.x - b.x, a.y - b.y);
  }
  return distance / count;
}

function ramerDouglasPeucker(points: readonly Point[], tolerance: number): Point[] {
  const first = points[0] as Point;
  const last = points.at(-1) as Point;
  let furthest = 0;
  let furthestIndex = -1;
  for (let index = 1; index < points.length - 1; index += 1) {
    const distance = distanceToSegment(points[index] as Point, first, last);
    if (distance > furthest) {
      furthest = distance;
      furthestIndex = index;
    }
  }
  if (furthest <= tolerance || furthestIndex < 0) return [{ ...first }, { ...last }];
  const left = ramerDouglasPeucker(points.slice(0, furthestIndex + 1), tolerance);
  const right = ramerDouglasPeucker(points.slice(furthestIndex), tolerance);
  return [...left.slice(0, -1), ...right];
}

function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) return Math.hypot(point.x - start.x, point.y - start.y);
  const amount = Math.max(0, Math.min(1,
    ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy),
  ));
  return Math.hypot(point.x - start.x - amount * dx, point.y - start.y - amount * dy);
}

function pointInPolygon(point: Point, polygon: readonly Point[]): boolean {
  let inside = false;
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const a = polygon[index] as Point;
    const b = polygon[previous] as Point;
    if (
      (a.y > point.y) !== (b.y > point.y) &&
      point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x
    ) inside = !inside;
  }
  return inside;
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const abC = orientation(a, b, c);
  const abD = orientation(a, b, d);
  const cdA = orientation(c, d, a);
  const cdB = orientation(c, d, b);
  if (abC === 0 && onSegment(a, c, b) || abD === 0 && onSegment(a, d, b) ||
      cdA === 0 && onSegment(c, a, d) || cdB === 0 && onSegment(c, b, d)) return true;
  return abC !== abD && cdA !== cdB;
}

function orientation(a: Point, b: Point, c: Point): -1 | 0 | 1 {
  const value = (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y);
  return Math.abs(value) < 1e-9 ? 0 : value > 0 ? 1 : -1;
}

function onSegment(a: Point, point: Point, b: Point): boolean {
  return point.x >= Math.min(a.x, b.x) && point.x <= Math.max(a.x, b.x) &&
    point.y >= Math.min(a.y, b.y) && point.y <= Math.max(a.y, b.y);
}
