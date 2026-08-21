import { clamp, isPointOnPage, type CanvasTransform, type Point } from "../canvas/geometry.js";
import {
  copyCanvasNode,
  type TextNode,
  type CanvasNode,
  type CanvasTextDocument,
  type RuntimeDocumentSnapshot,
} from "../document/model.js";
import { AddTextCommand } from "../editor/commands.js";
import type { TextCanvasEditor } from "../editor/editor-controller.js";
import { textObject } from "../objects/text/text-object.js";
import { traceStrokePath } from "../objects/stroke/stroke-object.js";
import { isPointInSelectionBounds } from "../objects/core/selection-presentation.js";
import {
  boundsIntersect,
  objectTypeFor,
  selectionBoundsForNodes,
  type SelectionBounds,
} from "../objects/core/canvas-object.js";
import {
  boundsForPoints,
  placeAgentResponse,
  plainTextForAgentNodes,
  polygonIntersectsBounds,
  recognizeAgentCommand,
  simplifyAgentGesture,
  suggestedAgentResponseAnchor,
  type AgentAnnotationVector,
  type AgentCapture,
  type AgentCaptureResponder,
  type AgentCaptureImage,
  type AgentRunState,
} from "./agent-capture.js";
import { AgentPreviewPatch } from "./canvas-operation.js";

interface AgentCaptureControllerOptions {
  readonly getTransform: () => CanvasTransform;
  readonly getSnapshot: () => Readonly<CanvasTextDocument>;
  readonly controller: TextCanvasEditor;
  readonly setSelection: (ids: readonly string[]) => void;
  readonly render: () => void;
  readonly pageColor: string;
  readonly inactivityMs: number;
  readonly onCapture?: (
    capture: AgentCapture,
    responder: AgentCaptureResponder,
  ) => void | Promise<void>;
  readonly onRunStateChange?: (state: AgentRunState) => void;
  readonly onPatchAccepted?: (
    snapshot: Readonly<CanvasTextDocument>,
    runId: string,
  ) => void | Promise<void>;
}

interface ActiveGesture {
  readonly pointerId: number;
  readonly kind: "lasso" | "annotation";
  readonly points: Point[];
}

const AGENT_INK_COLOR = "#5b4ff5";
const RESPONSE_FONT_SIZE = 48;
const RESPONSE_MAX_WIDTH = 760;

interface ReviewPresentation {
  readonly runId: string;
  readonly capturedNodeIds: readonly string[];
  readonly polygon: readonly Point[];
  readonly annotations: readonly AgentAnnotationVector[];
  readonly annotationBounds: SelectionBounds;
  readonly responseAnchor: Point;
  previewText: string;
  previewNode: TextNode | undefined;
  previewPatch: AgentPreviewPatch;
  stopped: boolean;
  stopHandler: (() => void | Promise<void>) | undefined;
  error: string | undefined;
  conflictHandler: ((result: import("./canvas-operation.js").CanvasOperationApplyResult) => void | Promise<void>) | undefined;
}

export class AgentCaptureController {
  private readonly options: AgentCaptureControllerOptions;
  private lassoPolygon: Point[] | undefined;
  private lassoBounds: SelectionBounds | undefined;
  private annotations: AgentAnnotationVector[] = [];
  private selectedNodes: CanvasNode[] = [];
  private active: ActiveGesture | undefined;
  private dispatchTimer: ReturnType<typeof setTimeout> | undefined;
  private runState: AgentRunState = "idle";
  private presentation: ReviewPresentation | undefined;
  private dashOffset = 0;
  private animationFrame: number | undefined;
  private generation = 0;
  private captureEnabled = true;
  private applyingAcceptedPatch = false;

  constructor(options: AgentCaptureControllerOptions) {
    this.options = options;
  }

  isDrawing(): boolean {
    return this.active !== undefined;
  }

  getRunState(): AgentRunState {
    return this.runState;
  }

  getPreviewSnapshot(): Readonly<CanvasTextDocument> | undefined {
    const patch = this.presentation?.previewPatch;
    return patch?.hasChanges() ? patch.getSnapshot() : undefined;
  }

  getActiveRunId(): string | undefined {
    return this.presentation?.runId;
  }

  hasAcceptableChanges(): boolean {
    return this.presentation !== undefined && hasReviewChanges(this.presentation);
  }

  setCaptureEnabled(enabled: boolean): void {
    this.captureEnabled = enabled;
  }

  /** Keeps an active preview based on the latest committed user document. */
  handleDocumentChange(snapshot: RuntimeDocumentSnapshot): void {
    if (this.presentation === undefined || this.applyingAcceptedPatch) return;
    this.presentation.previewPatch.rebase(snapshot);
    this.options.render();
  }

  isNodeLocked(id: string): boolean {
    if (this.selectedNodes.some((node) => node.id === id)) return true;
    const presentation = this.presentation;
    return presentation !== undefined && (
      presentation.previewPatch.getTouchedNodeIds().includes(id) ||
      presentation.capturedNodeIds.includes(id)
    );
  }

  isRegionLocked(bounds: SelectionBounds): boolean {
    const lasso = this.lassoBounds ?? (this.presentation === undefined
      ? undefined
      : boundsForPoints(this.presentation.polygon));
    if (lasso !== undefined && boundsIntersect(lasso, bounds)) return true;
    const presentation = this.presentation;
    if (presentation === undefined) return false;
    const response = expectedResponseBounds(presentation);
    if (boundsIntersect(response, bounds)) return true;
    const touched = new Set(presentation.previewPatch.getTouchedNodeIds());
    const snapshots = [this.options.getSnapshot(), presentation.previewPatch.getSnapshot()];
    return snapshots.some((snapshot) => snapshot.nodes.some((node) => {
      if (!touched.has(node.id)) return false;
      const nodeBounds = selectionBoundsForNodes([node], this.options.getTransform().scale);
      return nodeBounds !== undefined && boundsIntersect(nodeBounds, bounds);
    }));
  }

  acceptResponse(): boolean {
    if (
      !isReviewState(this.runState) ||
      this.presentation === undefined ||
      !hasReviewChanges(this.presentation)
    ) return false;
    this.accept();
    return true;
  }

  discardResponse(): boolean {
    if (!isReviewState(this.runState)) return false;
    this.discard();
    return true;
  }

  stopResponse(): boolean {
    if (!isRespondingState(this.runState)) return false;
    this.stopRun();
    return true;
  }

  abandonRun(): boolean {
    if (this.presentation !== undefined) {
      this.finishRun();
      return true;
    }
    return this.cancel();
  }

  hasDraft(): boolean {
    return this.lassoPolygon !== undefined || this.active !== undefined || this.annotations.length > 0;
  }

  begin(point: Point, pointerId: number): boolean {
    if (!this.captureEnabled && this.runState === "idle") return false;
    if (
      isRespondingState(this.runState) ||
      isReviewState(this.runState)
    ) {
      if (this.hitReviewAction(point)) return true;
      return false;
    }
    if (this.runState !== "idle" && this.runState !== "capturing") return false;
    const transform = this.options.getTransform();
    if (!isPointOnPage(point, transform)) return false;
    this.clearTimer();
    const kind = this.lassoPolygon === undefined ? "lasso" : "annotation";
    if (kind === "lasso") {
      this.clearDraft();
    }
    this.active = { pointerId, kind, points: [{ ...point }] };
    this.setRunState("capturing");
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
    if (!this.hasDraft() && this.runState !== "capturing") return false;
    this.generation += 1;
    this.clearTimer();
    this.active = undefined;
    this.clearDraft();
    this.presentation = undefined;
    this.setRunState("idle");
    return true;
  }

  destroy(): void {
    this.generation += 1;
    this.clearTimer();
    this.active = undefined;
    this.stopAnimation();
  }

  draw(context: CanvasRenderingContext2D, viewportScale: number): void {
    const activeLasso = this.active?.kind === "lasso" ? this.active.points : undefined;
    const polygon = activeLasso ?? this.lassoPolygon ?? this.presentation?.polygon;
    if (polygon !== undefined) {
      drawVector(context, polygon, viewportScale, {
        color: AGENT_INK_COLOR,
        width: 2,
        dash: [7, 5],
        close: this.lassoPolygon !== undefined || this.presentation !== undefined,
        dashOffset: this.dashOffset,
      });
    }
    drawAnnotations(context, this.annotations, viewportScale);
    if (this.active?.kind === "annotation") {
      drawVector(context, this.active.points, viewportScale, { color: AGENT_INK_COLOR, width: 4 });
    }
    const presentation = this.presentation;
    if (presentation !== undefined) {
      drawAnnotations(context, presentation.annotations, viewportScale);
      if (presentation.previewNode !== undefined) {
        drawPreview(context, presentation.previewNode, viewportScale);
      }
      if (this.runState === "thinking") {
        drawThinkingIndicator(context, presentation.responseAnchor, viewportScale);
      } else if (this.runState === "failed") {
        drawFailure(context, presentation, viewportScale);
      }
      drawReviewActions(context, this.reviewActions(), viewportScale);
    }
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
    const runId = createRunId();
    const runtimeSnapshot = this.options.controller.getRuntimeSnapshot();
    const snapshot = runtimeSnapshot.document;
    const annotations = this.annotations.map((annotation) => ({
      points: annotation.points.map((point) => ({ ...point })),
    }));
    const selectedNodes = this.selectedNodes.map(copyCanvasNode);
    const annotationBounds = boundsForPoints(annotations.flatMap((annotation) => annotation.points)) ?? bounds;
    const anchor = suggestedAgentResponseAnchor(
      annotationBounds,
      snapshot.page.width,
      snapshot.page.height,
      64,
    );
    const croppedPng = await renderAgentCapturePng(
      snapshot,
      bounds,
      annotations,
      this.options.pageColor,
    );
    if (generation !== this.generation) return;
    const capture: AgentCapture = {
      runId,
      canvasSnapshot: snapshot,
      runtimeSnapshot,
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
    this.presentation = {
      runId,
      capturedNodeIds: selectedNodes.map((node) => node.id),
      polygon: polygon.map((point) => ({ ...point })),
      annotations,
      annotationBounds: { ...annotationBounds },
      responseAnchor: anchor,
      previewText: "",
      previewNode: undefined,
      previewPatch: new AgentPreviewPatch(snapshot, runId, {
        revision: runtimeSnapshot.revision,
        nodeRevisions: runtimeSnapshot.nodeRevisions,
        requireExpectedRevisions: true,
      }),
      stopped: false,
      stopHandler: undefined,
      error: undefined,
      conflictHandler: undefined,
    };
    this.clearDraft();
    this.setRunState("thinking");
    this.startAnimation();
    let completed = false;
    const withCurrentPresentation = (
      action: (presentation: ReviewPresentation) => void,
    ): void => {
      const current = this.presentation;
      if (generation !== this.generation || completed || current === undefined || current.stopped) {
        return;
      }
      action(current);
    };
    const finishResponse = (state: "review" | "failed"): void => {
      completed = true;
      this.stopAnimation();
      this.setRunState(state);
    };
    const responder: AgentCaptureResponder = {
      appendText: (delta) => {
        if (typeof delta !== "string" || delta.length === 0) return;
        withCurrentPresentation((current) => {
          current.previewText += delta;
          this.updatePreview();
          this.setRunState("streaming");
        });
      },
      applyOperations: (message) => {
        withCurrentPresentation((current) => {
          const result = Array.isArray(message)
            ? current.previewPatch.applyOperations(message)
            : current.previewPatch.applyMessage(message);
          if (result.conflicts.length > 0 && current.conflictHandler !== undefined) {
            runInBackground(() => current.conflictHandler?.(result));
          }
          this.setRunState("streaming");
        });
      },
      complete: (text) => {
        withCurrentPresentation((current) => {
          if (text !== undefined) current.previewText = text;
          if (current.previewText.trim().length === 0) {
            responder.fail("The agent returned an empty response.");
            return;
          }
          this.updatePreview();
          finishResponse("review");
        });
      },
      completeOperations: () => {
        withCurrentPresentation((current) => {
          if (!current.previewPatch.hasChanges()) {
            current.error = "The agent returned no canvas changes.";
            finishResponse("failed");
          } else {
            finishResponse("review");
          }
        });
      },
      fail: (message = "The agent could not answer this request.") => {
        withCurrentPresentation((current) => {
          current.error = message;
          finishResponse("failed");
        });
      },
      cancelled: (message = "The agent stopped this run.") => {
        withCurrentPresentation(() => {
          completed = true;
          this.stopRun(false, message);
        });
      },
      onStopRequested: (handler) => {
        if (typeof handler !== "function") return;
        withCurrentPresentation((current) => {
          current.stopHandler = handler;
        });
      },
      onConflicts: (handler) => {
        if (typeof handler !== "function") return;
        withCurrentPresentation((current) => {
          current.conflictHandler = handler;
        });
      },
    };
    try {
      await this.options.onCapture?.(capture, responder);
      withCurrentPresentation((current) => {
        if (current.previewPatch.hasChanges()) responder.completeOperations();
        else if (current.previewText) responder.complete();
        else this.finishRun();
      });
    } catch (error) {
      responder.fail(error instanceof Error ? error.message : undefined);
    }
  }

  private updatePreview(): void {
    const presentation = this.presentation;
    if (presentation === undefined || presentation.previewText.length === 0) return;
    const draft: TextNode = {
      id: "agent-response-preview",
      type: "text",
      x: 0,
      y: 0,
      text: presentation.previewText,
      fontFamily: "handwritten",
      fontSize: RESPONSE_FONT_SIZE,
      maxWidth: RESPONSE_MAX_WIDTH,
    };
    const scale = this.options.getTransform().scale;
    const size = textObject.measureBox(draft, scale);
    const snapshot = this.options.getSnapshot();
    const placement = placeAgentResponse(
      presentation.annotationBounds,
      size.right - size.left,
      size.bottom - size.top + 56 / scale,
      snapshot.page.width,
      snapshot.page.height,
    );
    presentation.previewNode = { ...draft, x: placement.x, y: placement.y };
  }

  private hitReviewAction(point: Point): boolean {
    for (const action of this.reviewActions()) {
      if (!isPointInSelectionBounds(point, action.bounds)) continue;
      if (action.kind === "accept") this.accept();
      else if (action.kind === "stop") this.stopRun();
      else this.discard();
      return true;
    }
    return false;
  }

  private reviewActions(): ReviewAction[] {
    const presentation = this.presentation;
    if (presentation === undefined) return [];
    const scale = this.options.getTransform().scale;
    const preview = presentation.previewNode;
    const previewBox = preview === undefined
      ? undefined
      : textObject.measureBox(preview, scale);
    const top = (previewBox?.bottom ?? presentation.responseAnchor.y) +
      (this.runState === "thinking" ? 44 / scale : 12 / scale);
    const left = previewBox?.left ?? presentation.responseAnchor.x;
    const height = 34 / scale;
    const gap = 8 / scale;
    const discardWidth = 78 / scale;
    const actions: ReviewAction[] = [];
    if (isRespondingState(this.runState)) {
      const stopWidth = 58 / scale;
      actions.push({
        kind: "stop",
        label: "Stop",
        bounds: { left, top, right: left + stopWidth, bottom: top + height },
      });
    } else if (this.runState === "review") {
      const acceptWidth = 72 / scale;
      actions.push({
        kind: "accept",
        label: "Accept",
        bounds: { left, top, right: left + acceptWidth, bottom: top + height },
      });
      actions.push({
        kind: "discard",
        label: "Discard",
        bounds: {
          left: left + acceptWidth + gap,
          top,
          right: left + acceptWidth + gap + discardWidth,
          bottom: top + height,
        },
      });
    } else if (this.runState === "failed") {
      if (hasReviewChanges(presentation)) {
        const acceptWidth = 72 / scale;
        actions.push({ kind: "accept", label: "Accept", bounds: { left, top, right: left + acceptWidth, bottom: top + height } });
        actions.push({ kind: "discard", label: "Discard", bounds: { left: left + acceptWidth + gap, top, right: left + acceptWidth + gap + discardWidth, bottom: top + height } });
      } else {
        actions.push({ kind: "discard", label: "Discard", bounds: { left, top, right: left + discardWidth, bottom: top + height } });
      }
    }
    return actions;
  }

  private accept(): void {
    const presentation = this.presentation;
    if (presentation === undefined || !isReviewState(this.runState) || !hasReviewChanges(presentation)) return;
    this.applyingAcceptedPatch = true;
    try {
    if (presentation.previewPatch.hasChanges()) {
      this.options.controller.execute(presentation.previewPatch.createCommand());
    } else {
      const preview = presentation.previewNode;
      if (preview === undefined) return;
      this.options.controller.execute(new AddTextCommand({
        x: preview.x,
        y: preview.y,
        text: preview.text,
        fontFamily: "handwritten",
        fontSize: RESPONSE_FONT_SIZE,
        maxWidth: RESPONSE_MAX_WIDTH,
      }));
    }
    } finally {
      this.applyingAcceptedPatch = false;
    }
    const acceptedSnapshot = this.options.controller.getSnapshot();
    const onPatchAccepted = this.options.onPatchAccepted;
    this.finishRun();
    if (onPatchAccepted !== undefined) {
      runInBackground(() => onPatchAccepted(acceptedSnapshot, presentation.runId));
    }
  }

  private stopRun(notifyAgent = true, message = "Stopped. Review the received changes."): void {
    const presentation = this.presentation;
    if (presentation === undefined || presentation.stopped) return;
    presentation.stopped = true;
    presentation.error = message;
    this.stopAnimation();
    this.setRunState(hasReviewChanges(presentation)
      ? "review"
      : "failed");
    if (notifyAgent && presentation.stopHandler !== undefined) {
      runInBackground(presentation.stopHandler);
    }
  }

  private discard(): void {
    if (!isReviewState(this.runState)) return;
    this.finishRun();
  }

  private finishRun(): void {
    this.generation += 1;
    this.presentation = undefined;
    this.stopAnimation();
    this.setRunState("idle");
  }

  private setRunState(state: AgentRunState): void {
    if (state !== this.runState) {
      this.runState = state;
      this.options.onRunStateChange?.(state);
    }
    this.options.render();
  }

  private startAnimation(): void {
    if (this.animationFrame !== undefined) return;
    const tick = () => {
      if (!isRespondingState(this.runState)) {
        this.animationFrame = undefined;
        return;
      }
      this.dashOffset = (this.dashOffset - 0.8) % 12;
      this.options.render();
      this.animationFrame = requestAnimationFrame(tick);
    };
    this.animationFrame = requestAnimationFrame(tick);
  }

  private stopAnimation(): void {
    if (this.animationFrame !== undefined) cancelAnimationFrame(this.animationFrame);
    this.animationFrame = undefined;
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
  style: { readonly color: string; readonly width: number; readonly dash?: readonly number[]; readonly close?: boolean; readonly dashOffset?: number },
): void {
  if (points.length === 0) return;
  context.save();
  context.strokeStyle = style.color;
  context.fillStyle = style.color;
  context.lineWidth = style.width / scale;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.setLineDash((style.dash ?? []).map((amount) => amount / scale));
  context.lineDashOffset = (style.dashOffset ?? 0) / scale;
  traceStrokePath(context, points, style.width / (2 * scale), style.close ?? false);
  context.restore();
}

function drawAnnotations(
  context: CanvasRenderingContext2D,
  annotations: readonly AgentAnnotationVector[],
  scale: number,
): void {
  for (const annotation of annotations) {
    drawVector(context, annotation.points, scale, { color: AGENT_INK_COLOR, width: 4 });
  }
}

function drawThinkingIndicator(context: CanvasRenderingContext2D, anchor: Point, scale: number): void {
  const width = 132 / scale;
  const height = 32 / scale;
  context.save();
  context.fillStyle = "rgba(36, 35, 31, 0.9)";
  context.beginPath();
  context.roundRect(anchor.x, anchor.y, width, height, 12 / scale);
  context.fill();
  context.fillStyle = "#fffefa";
  context.font = `${13 / scale}px sans-serif`;
  context.textBaseline = "middle";
  context.fillText("Agent is thinking…", anchor.x + 12 / scale, anchor.y + height / 2);
  context.restore();
}

interface ReviewAction {
  readonly kind: "accept" | "discard" | "stop";
  readonly label: string;
  readonly bounds: SelectionBounds;
}

function drawPreview(context: CanvasRenderingContext2D, node: TextNode, scale: number): void {
  const box = textObject.measureBox(node, scale);
  context.save();
  context.fillStyle = "rgba(91, 79, 245, 0.06)";
  context.strokeStyle = "rgba(91, 79, 245, 0.5)";
  context.lineWidth = 1.5 / scale;
  context.setLineDash([6 / scale, 5 / scale]);
  context.beginPath();
  context.roundRect(box.left, box.top, box.right - box.left, box.bottom - box.top, 8 / scale);
  context.fill();
  context.stroke();
  context.restore();
  textObject.draw(context, node);
}

function drawReviewActions(
  context: CanvasRenderingContext2D,
  actions: readonly ReviewAction[],
  scale: number,
): void {
  context.save();
  context.font = `600 ${13 / scale}px sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  for (const action of actions) {
    const { left, top, right, bottom } = action.bounds;
    context.fillStyle = action.kind === "accept" ? "#5b4ff5" : "#fffefa";
    context.strokeStyle = action.kind === "accept" ? "#5b4ff5" : "#9ca3af";
    context.lineWidth = 1 / scale;
    context.beginPath();
    context.roundRect(left, top, right - left, bottom - top, 17 / scale);
    context.fill();
    context.stroke();
    context.fillStyle = action.kind === "accept" ? "#ffffff" : "#24231f";
    context.fillText(action.label, (left + right) / 2, (top + bottom) / 2);
  }
  context.restore();
}

function drawFailure(
  context: CanvasRenderingContext2D,
  presentation: ReviewPresentation,
  scale: number,
): void {
  const anchor = presentation.previewNode ?? {
    x: presentation.responseAnchor.x,
    y: presentation.responseAnchor.y,
  };
  context.save();
  context.fillStyle = "#b42318";
  context.font = `${14 / scale}px sans-serif`;
  context.textBaseline = "top";
  context.fillText(presentation.error ?? "The agent could not answer this request.", anchor.x, anchor.y);
  context.restore();
}

function createRunId(): string {
  return globalThis.crypto?.randomUUID?.() ??
    `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function hasReviewChanges(presentation: ReviewPresentation): boolean {
  return presentation.previewPatch.hasChanges() || presentation.previewNode !== undefined;
}

function isRespondingState(state: AgentRunState): boolean {
  return state === "thinking" || state === "streaming";
}

function isReviewState(state: AgentRunState): boolean {
  return state === "review" || state === "failed";
}

function expectedResponseBounds(presentation: ReviewPresentation): SelectionBounds {
  if (presentation.previewNode !== undefined) {
    return textObject.measureBox(presentation.previewNode, 1);
  }
  return {
    left: presentation.responseAnchor.x,
    top: presentation.responseAnchor.y,
    right: presentation.responseAnchor.x + RESPONSE_MAX_WIDTH,
    bottom: presentation.responseAnchor.y + 480,
  };
}

function runInBackground(task: () => void | Promise<void>): void {
  try {
    void Promise.resolve(task()).catch(() => undefined);
  } catch {
    // The local action has already completed; background notification is best-effort.
  }
}
