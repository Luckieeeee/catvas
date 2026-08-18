import { clamp, isPointOnPage, type CanvasTransform, type Point } from "../canvas/geometry.js";
import {
  copyCanvasNode,
  type CanvasNode,
  type CanvasTextDocument,
} from "../document/model.js";
import {
  objectTypeFor,
  selectionBoundsForNodes,
  type SelectionBounds,
} from "../objects/core/canvas-object.js";
import {
  boundsForPoints,
  plainTextForAgentNodes,
  polygonIntersectsBounds,
  recognizeAgentCommand,
  simplifyAgentGesture,
  suggestedAgentResponseAnchor,
  type AgentAnnotationVector,
  type AgentCapture,
  type AgentCaptureImage,
} from "./agent-capture.js";

interface AgentCaptureControllerOptions {
  readonly getTransform: () => CanvasTransform;
  readonly getSnapshot: () => Readonly<CanvasTextDocument>;
  readonly setSelection: (ids: readonly string[]) => void;
  readonly render: () => void;
  readonly pageColor: string;
  readonly inactivityMs: number;
  readonly onCapture?: (capture: AgentCapture) => void | Promise<void>;
}

interface ActiveGesture {
  readonly pointerId: number;
  readonly kind: "lasso" | "annotation";
  readonly points: Point[];
}

const AGENT_INK_COLOR = "#5b4ff5";

export class AgentCaptureController {
  private readonly options: AgentCaptureControllerOptions;
  private lassoPolygon: Point[] | undefined;
  private lassoBounds: SelectionBounds | undefined;
  private annotations: AgentAnnotationVector[] = [];
  private selectedNodes: CanvasNode[] = [];
  private active: ActiveGesture | undefined;
  private dispatchTimer: ReturnType<typeof setTimeout> | undefined;
  private thinkingAnchor: Point | undefined;
  private generation = 0;

  constructor(options: AgentCaptureControllerOptions) {
    this.options = options;
  }

  isDrawing(): boolean {
    return this.active !== undefined;
  }

  hasDraft(): boolean {
    return this.lassoPolygon !== undefined || this.active !== undefined || this.annotations.length > 0;
  }

  begin(point: Point, pointerId: number): boolean {
    const transform = this.options.getTransform();
    if (!isPointOnPage(point, transform)) return false;
    this.clearTimer();
    const kind = this.lassoPolygon === undefined ? "lasso" : "annotation";
    if (kind === "lasso") {
      this.clearDraft();
    }
    this.active = { pointerId, kind, points: [{ ...point }] };
    this.options.render();
    return true;
  }

  update(point: Point, pointerId: number): void {
    const active = this.active;
    if (active === undefined || active.pointerId !== pointerId) return;
    const transform = this.options.getTransform();
    const next = {
      x: clamp(point.x, 0, transform.pageWidth),
      y: clamp(point.y, 0, transform.pageHeight),
    };
    const previous = active.points.at(-1);
    if (previous !== undefined && Math.hypot(next.x - previous.x, next.y - previous.y) < 1 / transform.scale) {
      return;
    }
    active.points.push(next);
    this.options.render();
  }

  end(point: Point, pointerId: number): void {
    this.update(point, pointerId);
    const active = this.active;
    if (active === undefined || active.pointerId !== pointerId) return;
    this.active = undefined;
    const tolerance = 3 / this.options.getTransform().scale;
    if (active.kind === "lasso") {
      const polygon = simplifyAgentGesture(active.points, tolerance, true);
      const bounds = boundsForPoints(polygon);
      if (polygon.length < 4 || bounds === undefined || bounds.left === bounds.right || bounds.top === bounds.bottom) {
        this.cancel();
        return;
      }
      this.lassoPolygon = polygon;
      this.lassoBounds = bounds;
      this.selectedNodes = this.nodesIntersecting(polygon);
      this.options.setSelection(this.selectedNodes.map((node) => node.id));
    } else {
      const points = simplifyAgentGesture(active.points, tolerance);
      if (points.length > 0) this.annotations.push({ points });
      this.scheduleDispatch();
    }
    this.options.render();
  }

  cancelPointer(pointerId: number): void {
    if (this.active?.pointerId !== pointerId) return;
    this.active = undefined;
    this.options.render();
  }

  cancel(): boolean {
    if (!this.hasDraft() && this.thinkingAnchor === undefined) return false;
    this.generation += 1;
    this.clearTimer();
    this.active = undefined;
    this.clearDraft();
    this.thinkingAnchor = undefined;
    this.options.render();
    return true;
  }

  destroy(): void {
    this.generation += 1;
    this.clearTimer();
    this.active = undefined;
  }

  draw(context: CanvasRenderingContext2D, viewportScale: number): void {
    const activeLasso = this.active?.kind === "lasso" ? this.active.points : undefined;
    const polygon = activeLasso ?? this.lassoPolygon;
    if (polygon !== undefined) {
      drawVector(context, polygon, viewportScale, {
        color: AGENT_INK_COLOR,
        width: 2,
        dash: [7, 5],
        close: this.lassoPolygon !== undefined,
      });
    }
    for (const annotation of this.annotations) {
      drawVector(context, annotation.points, viewportScale, {
        color: AGENT_INK_COLOR,
        width: 4,
      });
    }
    if (this.active?.kind === "annotation") {
      drawVector(context, this.active.points, viewportScale, { color: AGENT_INK_COLOR, width: 4 });
    }
    if (this.thinkingAnchor !== undefined) drawThinkingIndicator(context, this.thinkingAnchor, viewportScale);
  }

  private nodesIntersecting(polygon: readonly Point[]): CanvasNode[] {
    const snapshot = this.options.getSnapshot();
    const scale = this.options.getTransform().scale;
    return snapshot.nodes.filter((node) => {
      const bounds = selectionBoundsForNodes([node], scale);
      return bounds !== undefined && polygonIntersectsBounds(polygon, bounds);
    }).map(copyCanvasNode);
  }

  private scheduleDispatch(): void {
    this.clearTimer();
    this.dispatchTimer = setTimeout(() => {
      this.dispatchTimer = undefined;
      void this.dispatch().catch(() => undefined);
    }, this.options.inactivityMs);
  }

  private async dispatch(): Promise<void> {
    const polygon = this.lassoPolygon;
    const bounds = this.lassoBounds;
    if (polygon === undefined || bounds === undefined || this.annotations.length === 0) return;
    const generation = ++this.generation;
    const snapshot = this.options.getSnapshot();
    const annotations = this.annotations.map((annotation) => ({
      points: annotation.points.map((point) => ({ ...point })),
    }));
    const selectedNodes = this.selectedNodes.map(copyCanvasNode);
    const anchor = suggestedAgentResponseAnchor(
      bounds,
      snapshot.page.width,
      snapshot.page.height,
      48 / this.options.getTransform().scale,
    );
    const croppedPng = await renderAgentCapturePng(
      snapshot,
      bounds,
      annotations,
      this.options.pageColor,
    );
    if (generation !== this.generation) return;
    const capture: AgentCapture = {
      lasso: {
        polygon: polygon.map((point) => ({ ...point })),
        bounds: { ...bounds },
      },
      selectedNodes,
      plainText: plainTextForAgentNodes(selectedNodes),
      annotations,
      recognizedCommand: recognizeAgentCommand(annotations),
      suggestedResponseAnchor: anchor,
      croppedPng,
    };
    this.clearDraft();
    this.thinkingAnchor = anchor;
    this.options.render();
    try {
      await this.options.onCapture?.(capture);
    } finally {
      if (generation === this.generation) {
        this.thinkingAnchor = undefined;
        this.options.render();
      }
    }
  }

  private clearTimer(): void {
    clearTimeout(this.dispatchTimer);
    this.dispatchTimer = undefined;
  }

  private clearDraft(): void {
    this.lassoPolygon = undefined;
    this.lassoBounds = undefined;
    this.annotations = [];
    this.selectedNodes = [];
    this.options.setSelection([]);
  }
}

export async function renderAgentCapturePng(
  snapshot: Readonly<CanvasTextDocument>,
  crop: SelectionBounds,
  annotations: readonly AgentAnnotationVector[],
  pageColor = "#ffffff",
): Promise<AgentCaptureImage> {
  const left = clamp(crop.left, 0, snapshot.page.width);
  const top = clamp(crop.top, 0, snapshot.page.height);
  const right = clamp(crop.right, left, snapshot.page.width);
  const bottom = clamp(crop.bottom, top, snapshot.page.height);
  const worldWidth = Math.max(1, right - left);
  const worldHeight = Math.max(1, bottom - top);
  const outputScale = Math.min(1, 1600 / Math.max(worldWidth, worldHeight));
  const width = Math.max(1, Math.round(worldWidth * outputScale));
  const height = Math.max(1, Math.round(worldHeight * outputScale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("Canvas 2D is not available");
  context.fillStyle = pageColor;
  context.fillRect(0, 0, width, height);
  context.setTransform(outputScale, 0, 0, outputScale, -left * outputScale, -top * outputScale);
  for (const node of snapshot.nodes) objectTypeFor(node).draw(context, node);
  for (const annotation of annotations) {
    drawVector(context, annotation.points, outputScale, { color: AGENT_INK_COLOR, width: 4 });
  }
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => value === null ? reject(new Error("Could not encode capture PNG")) : resolve(value), "image/png");
  });
  return { blob, width, height };
}

function drawVector(
  context: CanvasRenderingContext2D,
  points: readonly Point[],
  scale: number,
  style: { readonly color: string; readonly width: number; readonly dash?: readonly number[]; readonly close?: boolean },
): void {
  const first = points[0];
  if (first === undefined) return;
  context.save();
  context.strokeStyle = style.color;
  context.fillStyle = style.color;
  context.lineWidth = style.width / scale;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.setLineDash((style.dash ?? []).map((amount) => amount / scale));
  if (points.length === 1) {
    context.beginPath();
    context.arc(first.x, first.y, style.width / (2 * scale), 0, Math.PI * 2);
    context.fill();
  } else {
    context.beginPath();
    context.moveTo(first.x, first.y);
    for (const point of points.slice(1)) context.lineTo(point.x, point.y);
    if (style.close) context.closePath();
    context.stroke();
  }
  context.restore();
}

function drawThinkingIndicator(context: CanvasRenderingContext2D, anchor: Point, scale: number): void {
  const width = 58 / scale;
  const height = 32 / scale;
  context.save();
  context.fillStyle = "rgba(36, 35, 31, 0.9)";
  context.beginPath();
  context.roundRect(anchor.x, anchor.y, width, height, 12 / scale);
  context.fill();
  context.fillStyle = "#fffefa";
  for (let index = 0; index < 3; index += 1) {
    context.beginPath();
    context.arc(anchor.x + (19 + index * 10) / scale, anchor.y + 16 / scale, 2.5 / scale, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
}

