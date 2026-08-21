import type {
  CanvasNode,
  CanvasTextDocument,
  TextNodeStyle,
} from "../document/model.js";
import type {
  TextCanvasEditor,
} from "../editor/editor-controller.js";
import { CanvasNavigationController } from "./canvas-navigation.js";
import { clientToLocal, isEditableTarget } from "./dom.js";
import {
  computeFitTransform,
  isPointOnPage,
  resizeViewport,
  screenToWorld,
  zoomViewport,
  type CanvasTransform,
  type Point,
} from "./geometry.js";
import {
  boundsForPoint,
  boundsIntersect,
  canvasToolFor,
  hitTestObjects,
  objectTypeFor,
  selectionBoundsForNodes,
  type SelectionBounds,
} from "../objects/core/canvas-object.js";
import { ObjectInteractionController } from "../objects/core/object-interaction.js";
import {
  activateObject,
  type CanvasTool,
  type CanvasToolType,
} from "../objects/core/canvas-tool.js";
import {
  drawSelectionBox,
  drawSelectionMarquee,
  hitTestSelectionHandle,
  isPointInSelectionBounds,
} from "../objects/core/selection-presentation.js";
import { loadHandwrittenFont } from "../objects/text/text-layout.js";
import { AgentCaptureController } from "../agent/agent-capture-controller.js";
import type {
  AgentCapture,
  AgentCaptureResponder,
  AgentRunState,
} from "../agent/agent-capture.js";

export type { CanvasTool } from "../objects/core/canvas-tool.js";

export interface BackingStoreSize {
  readonly width: number;
  readonly height: number;
}

export interface CanvasTextRendererOptions {
  readonly canvas: HTMLCanvasElement;
  readonly controller: TextCanvasEditor;
  /** Defaults to document.body. The input itself uses fixed positioning. */
  readonly inputParent?: HTMLElement;
  readonly backgroundColor?: string;
  readonly pageColor?: string;
  readonly boundaryColor?: string;
  readonly initialTool?: CanvasTool;
  /** Optional style applied to text created by page clicks. */
  readonly newTextStyle?: TextNodeStyle;
  readonly onToolChange?: (tool: CanvasTool) => void;
  readonly onChange?: (document: Readonly<CanvasTextDocument>) => void;
  /** Called after two seconds without additional agent annotation ink. */
  readonly onAgentCapture?: (
    capture: AgentCapture,
    responder: AgentCaptureResponder,
  ) => void | Promise<void>;
  readonly onAgentRunStateChange?: (state: AgentRunState) => void;
  readonly onAgentPatchAccepted?: (
    document: Readonly<CanvasTextDocument>,
    runId: string,
  ) => void | Promise<void>;
  /** Primarily useful for deterministic integration tests. Defaults to 2000 ms. */
  readonly agentInactivityMs?: number;
}

interface PointerInteractionController {
  beginDrag(clientPoint: Point, pointerId: number): boolean;
  updateDrag(clientPoint: Point, pointerId: number): void;
  endDrag(clientPoint: Point, pointerId: number): void;
  cancelDrag(pointerId: number): void;
}

export function computeBackingStoreSize(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): BackingStoreSize {
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth < 0 || cssHeight < 0) {
    throw new RangeError("CSS dimensions must be finite, non-negative numbers");
  }
  if (!Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) {
    throw new RangeError("devicePixelRatio must be a positive finite number");
  }
  return {
    width: Math.max(1, Math.round(cssWidth * devicePixelRatio)),
    height: Math.max(1, Math.round(cssHeight * devicePixelRatio)),
  };
}

/**
 * Canvas 2D presentation for TextCanvasEditor.
 *
 * History policy: an active input is committed before undo or redo is attempted.
 * Empty text therefore removes an existing label (or cancels an empty creation)
 * before history moves one step.
 */
export class CanvasTextRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly controller: TextCanvasEditor;
  private readonly inputParent: HTMLElement;
  private readonly backgroundColor: string;
  private readonly pageColor: string;
  private readonly boundaryColor: string;
  private readonly onChange: ((document: Readonly<CanvasTextDocument>) => void) | undefined;
  private readonly onToolChange: ((tool: CanvasTool) => void) | undefined;
  private readonly newTextStyle: TextNodeStyle;
  private readonly eventController = new AbortController();
  private readonly navigation: CanvasNavigationController;
  private readonly resizeObserver: ResizeObserver;
  private readonly unsubscribe: () => void;
  private readonly interaction: ObjectInteractionController;
  private readonly agentCapture: AgentCaptureController;
  private readonly agentInteraction: PointerInteractionController;
  private readonly agentControls: AgentDomControls;
  private transform: CanvasTransform;
  private fitScale = 1;
  private hasSized = false;
  private selectedNodeIds: string[] = [];
  private activeTool: CanvasToolType;
  private cachedSnapshot: Readonly<CanvasTextDocument>;
  private destroyed = false;

  constructor(options: CanvasTextRendererOptions) {
    this.canvas = options.canvas;
    this.controller = options.controller;
    this.cachedSnapshot = this.controller.getSnapshot();
    this.inputParent = options.inputParent ?? document.body;
    this.backgroundColor = options.backgroundColor ?? "#e6e8ec";
    this.pageColor = options.pageColor ?? "#ffffff";
    this.boundaryColor = options.boundaryColor ?? "#a8adb7";
    this.onChange = options.onChange;
    this.onToolChange = options.onToolChange;
    this.newTextStyle = { ...options.newTextStyle };
    this.activeTool = canvasToolFor(options.initialTool ?? "text");
    this.agentControls = createAgentDomControls(this.inputParent, {
      stop: () => this.stopAgentResponse(),
      accept: () => this.acceptAgentResponse(),
      discard: () => this.discardAgentResponse(),
    });

    const context = this.canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D is not available");
    }
    this.context = context;
    this.canvas.style.display = "block";
    this.canvas.tabIndex = this.canvas.tabIndex < 0 ? 0 : this.canvas.tabIndex;
    this.canvas.setAttribute(
      "aria-label",
      "Canvas. Add text or brush strokes. Use Select to select one object or drag a box around several objects, then move or scale the selection. Hold Space and drag to pan; pinch to zoom.",
    );
    this.canvas.addEventListener("dblclick", this.handleDoubleClick, {
      signal: this.eventController.signal,
    });

    const page = this.cachedSnapshot.page;
    this.transform = computeFitTransform(1, 1, page.width, page.height);
    this.interaction = new ObjectInteractionController({
      canvas: this.canvas,
      controller: this.controller,
      inputParent: this.inputParent,
      getTransform: () => this.transform,
      getActiveTool: () => this.activeTool,
      getSelection: () => this.getSelectedNodes(),
      getSelectionBounds: () => this.getSelectionBounds(),
      clientToWorld: (clientX, clientY) => this.clientToWorld(clientX, clientY),
      hitTest: (world) => this.hitTestAtWorldPoint(world),
      hitTestSelectionBox: (world) => this.hitTestSelectionBoxAtWorldPoint(world),
      hitTestResizeHandle: (world) => this.hitTestResizeHandleAtWorldPoint(world),
      nodesInBounds: (bounds) => this.nodesInBounds(bounds),
      isNodeLocked: (id) => this.agentCapture?.isNodeLocked(id) ?? false,
      isRegionLocked: (bounds) => this.agentCapture?.isRegionLocked(bounds) ?? false,
      setSelection: (ids) => this.setSelection(ids),
      applySelectionCursor: () => this.applySelectionCursor(),
      render: () => this.render(),
    });
    this.agentCapture = new AgentCaptureController({
      controller: this.controller,
      getTransform: () => this.transform,
      getSnapshot: () => this.cachedSnapshot,
      setSelection: (ids) => this.setSelection(ids),
      render: () => this.render(),
      pageColor: this.pageColor,
      inactivityMs: options.agentInactivityMs ?? 2_000,
      ...(options.onAgentCapture === undefined ? {} : { onCapture: options.onAgentCapture }),
      onRunStateChange: (state) => {
        updateAgentDomControls(this.agentControls, state, this.agentCapture);
        options.onAgentRunStateChange?.(state);
      },
      ...(options.onAgentPatchAccepted === undefined
        ? {}
        : { onPatchAccepted: options.onAgentPatchAccepted }),
    });
    this.agentInteraction = {
      beginDrag: (point, pointerId) => this.agentCapture.begin(
        this.clientPointToWorld(point),
        pointerId,
      ),
      updateDrag: (point, pointerId) => this.agentCapture.update(
        this.clientPointToWorld(point),
        pointerId,
      ),
      endDrag: (point, pointerId) => this.agentCapture.end(
        this.clientPointToWorld(point),
        pointerId,
      ),
      cancelDrag: (pointerId) => this.agentCapture.cancelPointer(pointerId),
    };
    this.unsubscribe = this.controller.subscribe((event) => {
      this.cachedSnapshot = event.snapshot;
      this.agentCapture.handleDocumentChange(this.controller.getRuntimeSnapshot());
      if (event.type === "edit-session-change") {
        if (event.reason === "begin") {
          if (event.session.kind === "edit") {
            this.selectedNodeIds = [event.session.id];
          }
          this.interaction.showInput(event.session);
        } else {
          this.interaction.finishInput("remove");
        }
      }
      this.reconcileSelection(event.snapshot);
      this.render(event.snapshot);
      this.onChange?.(event.snapshot);
    });

    this.navigation = new CanvasNavigationController({
      canvas: this.canvas,
      getTransform: () => this.transform,
      getFitScale: () => this.fitScale,
      getDefaultCursor: () => this.defaultCursor(),
      setTransform: (transform) => this.setViewportTransform(transform),
      onActivate: ({ x, y }) => this.activateAtClientPoint(x, y),
      onGestureStart: () => this.interaction.finishInput("commit"),
      onInteractionStart: (point, pointerId) => this.pointerInteraction().beginDrag(point, pointerId),
      onInteractionMove: (point, pointerId) => this.pointerInteraction().updateDrag(point, pointerId),
      onInteractionEnd: (point, pointerId) => this.pointerInteraction().endDrag(point, pointerId),
      onInteractionCancel: (pointerId) => this.pointerInteraction().cancelDrag(pointerId),
      onHover: (point) => this.updateHoverCursor(point),
      onHoverEnd: () => this.resetHoverCursor(),
    });

    const listenerOptions = { signal: this.eventController.signal };
    window.addEventListener("keydown", this.handleKeyDown, listenerOptions);
    window.addEventListener("resize", this.resize, listenerOptions);
    window.addEventListener("scroll", () => this.interaction.reposition(), {
      ...listenerOptions,
      capture: true,
    });
    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(this.canvas);
    this.resize();
    this.applySelectionCursor();
    this.onChange?.(this.cachedSnapshot);
    void loadHandwrittenFont().then(() => {
      if (!this.destroyed) this.refreshPresentation();
    }).catch(() => undefined);
  }

  getTransform(): CanvasTransform {
    return { ...this.transform };
  }

  getSelectedNodeId(): string | undefined {
    return this.selectedNodeIds.length === 1 ? this.selectedNodeIds[0] : undefined;
  }

  getSelectedNodeIds(): readonly string[] {
    return [...this.selectedNodeIds];
  }

  getTool(): CanvasTool {
    return this.activeTool.type;
  }

  getAgentRunState(): AgentRunState {
    return this.agentCapture.getRunState();
  }

  getAgentRunId(): string | undefined {
    return this.agentCapture.getActiveRunId();
  }

  setAgentConnectionAvailable(available: boolean): void {
    this.agentCapture.setCaptureEnabled(available);
  }

  getAgentPreviewSnapshot(): Readonly<CanvasTextDocument> | undefined {
    return this.agentCapture.getPreviewSnapshot();
  }

  acceptAgentResponse(): boolean {
    return this.agentCapture.acceptResponse();
  }

  discardAgentResponse(): boolean {
    return this.agentCapture.discardResponse();
  }

  stopAgentResponse(): boolean {
    return this.agentCapture.stopResponse();
  }

  abandonAgentRun(): boolean {
    return this.agentCapture.abandonRun();
  }

  setTool(tool: CanvasTool): void {
    const nextTool = canvasToolFor(tool);
    if (nextTool === this.activeTool) return;
    this.interaction.finishInput("commit");
    if (this.agentCapture.getRunState() === "idle" || this.agentCapture.getRunState() === "capturing") {
      this.agentCapture.cancel();
    }
    this.activeTool = nextTool;
    if (tool === "agent" || tool === "stroke" || tool === "text" && (
      this.selectedNodeIds.length > 1 || this.getSelectedNode()?.type !== "text"
    )) {
      this.selectedNodeIds = [];
      this.render();
    }
    this.applySelectionCursor();
    this.onToolChange?.(nextTool.type);
  }

  selectNode(id: string | undefined): void {
    this.selectNodes(id === undefined ? [] : [id]);
  }

  selectNodes(ids: readonly string[]): void {
    for (const id of ids) {
      if (!this.cachedSnapshot.nodes.some((node) => node.id === id)) {
        throw new RangeError(`No canvas node exists with ID ${JSON.stringify(id)}`);
      }
    }
    this.setSelection(ids);
  }

  selectTextNode(id: string | undefined): void {
    this.selectNode(id);
  }

  render(documentSnapshot = this.cachedSnapshot): void {
    if (this.destroyed) {
      return;
    }
    const ratio = getDevicePixelRatio();
    const { viewportWidth, viewportHeight } = this.transform;
    this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.context.fillStyle = this.backgroundColor;
    this.context.fillRect(0, 0, viewportWidth, viewportHeight);

    const { scale, offsetX, offsetY, pageWidth, pageHeight } = this.transform;
    this.context.setTransform(
      ratio * scale,
      0,
      0,
      ratio * scale,
      ratio * offsetX,
      ratio * offsetY,
    );
    this.context.fillStyle = this.pageColor;
    this.context.fillRect(0, 0, pageWidth, pageHeight);
    this.context.strokeStyle = this.boundaryColor;
    this.context.lineWidth = 1 / scale;
    this.context.strokeRect(0, 0, pageWidth, pageHeight);

    const presentedSnapshot = this.agentCapture.getPreviewSnapshot() ?? documentSnapshot;
    const editingId = this.interaction.getEditingNodeId();
    for (const node of presentedSnapshot.nodes) {
      if (node.id === editingId) {
        continue;
      }
      const presented = this.interaction.presentNode(node);
      objectTypeFor(presented).draw(this.context, presented);
    }
    const draftNode = this.interaction.getDraftNode();
    if (draftNode !== undefined) objectTypeFor(draftNode).draw(this.context, draftNode);
    this.drawSelection(presentedSnapshot);
    this.agentCapture.draw(this.context, this.transform.scale);
  }

  undo(): void {
    if (this.agentCapture.getRunState() !== "idle") return;
    this.interaction.finishInput("commit");
    this.controller.undo();
  }

  redo(): void {
    if (this.agentCapture.getRunState() !== "idle") return;
    this.interaction.finishInput("commit");
    this.controller.redo();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.agentCapture.destroy();
    this.agentControls.root.remove();
    this.interaction.destroy();
    this.resizeObserver.disconnect();
    this.unsubscribe();
    this.navigation.destroy();
    this.eventController.abort();
  }

  private readonly resize = (): void => {
    if (this.destroyed) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    const ratio = getDevicePixelRatio();
    const { width: bitmapWidth, height: bitmapHeight } = computeBackingStoreSize(
      width,
      height,
      ratio,
    );
    if (this.canvas.width !== bitmapWidth || this.canvas.height !== bitmapHeight) {
      this.canvas.width = bitmapWidth;
      this.canvas.height = bitmapHeight;
    }
    const page = this.cachedSnapshot.page;
    const fit = computeFitTransform(width, height, page.width, page.height);
    if (!this.hasSized) {
      this.transform = fit;
      this.fitScale = fit.scale;
      this.hasSized = true;
    } else {
      const zoomFactor = this.transform.scale / this.fitScale;
      const resized = resizeViewport(this.transform, width, height);
      const targetScale = fit.scale * zoomFactor;
      this.transform = zoomViewport(
        resized,
        targetScale / resized.scale,
        { x: width / 2, y: height / 2 },
      );
      this.fitScale = fit.scale;
    }
    this.refreshPresentation();
  };

  private activateAtClientPoint(clientX: number, clientY: number): void {
    this.interaction.finishInput("commit");
    const world = this.clientToWorld(clientX, clientY);
    if (!isPointOnPage(world, this.transform)) {
      return;
    }
    const hit = this.hitTestAtWorldPoint(world);
    if (this.agentCapture.isRegionLocked(boundsForPoint(world))) return;
    if (hit === undefined) {
      this.setSelection([]);
      if (this.activeTool.type === "text") {
        this.controller.beginCreate(world.x, world.y, this.newTextStyle);
      } else {
        this.activeTool.create?.(this.controller, world);
      }
    } else {
      if (this.agentCapture.isNodeLocked(hit.id)) return;
      const onlySelected = this.getSelectedNodeId();
      if (onlySelected !== hit.id || !activateObject(this.activeTool, this.controller, hit)) {
        this.setSelection([hit.id]);
      }
    }
  }

  private readonly handleDoubleClick = (event: MouseEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const world = this.clientToWorld(event.clientX, event.clientY);
    if (this.hitTestResizeHandleAtWorldPoint(world)) {
      event.preventDefault();
      return;
    }
    const selectedId = this.getSelectedNodeId();
    if (selectedId === undefined) return;
    const hit = this.hitTestAtWorldPoint(world);
    if (
      hit === undefined || hit.id !== selectedId || this.agentCapture.isNodeLocked(hit.id) ||
      !activateObject(objectTypeFor(hit).tool, this.controller, hit)
    ) {
      return;
    }
    this.setSelection([hit.id]);
    event.preventDefault();
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    const isMac = navigator.platform.toLowerCase().includes("mac");
    const modifier = isMac
      ? event.metaKey
      : event.ctrlKey;
    const key = event.key.toLowerCase();
    const supportedKey = isMac ? key === "z" : key === "z" || key === "y";
    if (modifier && !event.altKey && supportedKey) {
      const redo = !isMac && key === "y" || key === "z" && event.shiftKey;
      event.preventDefault();
      if (redo) {
        this.redo();
      } else {
        this.undo();
      }
      return;
    }
    if (isEditableTarget(event.target) || modifier || event.altKey) {
      return;
    }
    if (event.key === "Enter") {
      const selected = this.getSelectedNode();
      if (selected !== undefined && !this.agentCapture.isNodeLocked(selected.id) && activateObject(objectTypeFor(selected).tool, this.controller, selected)) {
        event.preventDefault();
      }
    } else if (event.key === "Escape" && this.activeTool.type === "agent" && this.agentCapture.cancel()) {
      event.preventDefault();
    } else if (event.key === "Escape" && this.selectedNodeIds.length > 0) {
      event.preventDefault();
      this.setSelection([]);
    }
  };

  private updateHoverCursor(clientPoint: Point): void {
    if (this.interaction.isBusy()) {
      return;
    }
    const world = this.clientToWorld(clientPoint.x, clientPoint.y);
    this.canvas.style.cursor = this.hitTestResizeHandleAtWorldPoint(world)
      ? "nwse-resize"
      : this.hitTestAtWorldPoint(world) !== undefined || this.hitTestSelectionBoxAtWorldPoint(world)
        ? "move" : this.activeTool.type === "select" ? "crosshair" : this.activeTool.cursor;
  }

  private resetHoverCursor(): void {
    if (!this.interaction.isDragging()) {
      this.applySelectionCursor();
    }
  }

  private hitTestAtWorldPoint(point: Point): CanvasNode | undefined {
    const snapshot = this.cachedSnapshot;
    const selectableNodes = this.activeTool.type === "select"
      ? snapshot.nodes
      : this.activeTool.type === "text"
        ? snapshot.nodes.filter((node) => node.type === "text")
        : [];
    return hitTestObjects(
      selectableNodes,
      point,
      this.getSelectedNodeId(),
      this.transform.scale,
    );
  }

  private hitTestResizeHandleAtWorldPoint(point: Point): boolean {
    if (this.selectedNodeIds.length === 0) return false;
    if (this.activeTool.type !== "select" && this.getSelectedNode()?.type !== "text") return false;
    const selected = this.getSelectedNode();
    if (selected !== undefined) {
      return objectTypeFor(selected).hitResizeHandle(selected, point, this.transform.scale);
    }
    const bounds = this.getSelectionBounds();
    return bounds !== undefined && hitTestSelectionHandle(bounds, point, this.transform.scale);
  }

  private hitTestSelectionBoxAtWorldPoint(point: Point): boolean {
    const bounds = this.getSelectionBounds();
    return bounds !== undefined && isPointInSelectionBounds(point, bounds);
  }

  private clientToWorld(clientX: number, clientY: number): Point {
    return screenToWorld(clientToLocal(this.canvas, clientX, clientY), this.transform);
  }

  private clientPointToWorld(point: Point): Point {
    return this.clientToWorld(point.x, point.y);
  }

  private pointerInteraction(): PointerInteractionController {
    return this.activeTool.type === "agent" ? this.agentInteraction : this.interaction;
  }

  private setViewportTransform(transform: CanvasTransform): void {
    this.transform = transform;
    this.refreshPresentation();
  }

  private refreshPresentation(): void {
    this.render();
    this.interaction.reposition();
  }

  private setSelection(ids: readonly string[]): void {
    const unique = [...new Set(ids)];
    if (
      unique.length === this.selectedNodeIds.length &&
      unique.every((id, index) => id === this.selectedNodeIds[index])
    ) return;
    this.selectedNodeIds = unique;
    this.applySelectionCursor();
    this.render();
  }

  private reconcileSelection(snapshot: Readonly<CanvasTextDocument>): void {
    const existing = new Set(snapshot.nodes.map((node) => node.id));
    const reconciled = this.selectedNodeIds.filter((id) => existing.has(id));
    if (reconciled.length !== this.selectedNodeIds.length) {
      this.selectedNodeIds = reconciled;
      this.interaction.clearDrag();
      this.applySelectionCursor();
    }
  }

  private applySelectionCursor(): void {
    this.canvas.style.cursor = this.defaultCursor();
  }

  private defaultCursor(): string {
    return this.activeTool.type === "agent" || this.selectedNodeIds.length === 0
      ? this.activeTool.cursor
      : "move";
  }

  private getSelectedNode(
    snapshot: Readonly<CanvasTextDocument> = this.cachedSnapshot,
  ): CanvasNode | undefined {
    const id = this.getSelectedNodeId();
    return id === undefined ? undefined : snapshot.nodes.find((node) => node.id === id);
  }

  private getSelectedNodes(
    snapshot: Readonly<CanvasTextDocument> = this.cachedSnapshot,
  ): CanvasNode[] {
    const ids = new Set(this.selectedNodeIds);
    return snapshot.nodes.filter((node) => ids.has(node.id));
  }

  private getSelectionBounds(): SelectionBounds | undefined {
    return selectionBoundsForNodes(
      this.getSelectedNodes().map((node) => this.interaction.presentNode(node)),
      this.transform.scale,
    );
  }

  private nodesInBounds(bounds: SelectionBounds): CanvasNode[] {
    return this.cachedSnapshot.nodes.filter((node) => {
      const nodeBounds = selectionBoundsForNodes([node], this.transform.scale);
      return nodeBounds !== undefined && boundsIntersect(bounds, nodeBounds);
    });
  }

  private drawSelection(snapshot: Readonly<CanvasTextDocument>): void {
    if (this.activeTool.type === "agent") return;
    const selected = this.getSelectedNodes(snapshot)
      .map((node) => this.interaction.presentNode(node));
    if (selected.length > 0 && this.interaction.getEditingNodeId() !== selected[0]?.id) {
      const only = selected.length === 1 ? selected[0] : undefined;
      if (only !== undefined) {
        objectTypeFor(only).drawSelection(this.context, only, this.transform.scale);
      } else {
        const bounds = selectionBoundsForNodes(selected, this.transform.scale);
        if (bounds !== undefined) drawSelectionBox(this.context, bounds, this.transform.scale);
      }
    }
    const marquee = this.interaction.getMarqueeBounds();
    if (marquee !== undefined) {
      drawSelectionMarquee(this.context, marquee, this.transform.scale);
    }
  }
}

function getDevicePixelRatio(): number {
  return Math.max(1, Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1);
}

interface AgentDomControls {
  readonly root: HTMLDivElement;
  readonly status: HTMLParagraphElement;
  readonly stop: HTMLButtonElement;
  readonly accept: HTMLButtonElement;
  readonly discard: HTMLButtonElement;
}

function createAgentDomControls(
  parent: HTMLElement,
  actions: { readonly stop: () => unknown; readonly accept: () => unknown; readonly discard: () => unknown },
): AgentDomControls {
  const root = document.createElement("div");
  root.className = "canvas-agent-dom-controls";
  root.hidden = true;
  const status = document.createElement("p");
  status.className = "canvas-agent-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  const stop = agentButton("Stop", actions.stop);
  const accept = agentButton("Accept", actions.accept);
  const discard = agentButton("Discard", actions.discard);
  root.append(status, stop, accept, discard);
  parent.append(root);
  return { root, status, stop, accept, discard };
}

function agentButton(label: string, action: () => unknown): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.setAttribute("aria-label", `${label} agent response`);
  button.addEventListener("click", action);
  return button;
}

function updateAgentDomControls(
  controls: AgentDomControls,
  state: AgentRunState,
  capture: AgentCaptureController,
): void {
  controls.root.hidden = state === "idle" || state === "capturing";
  controls.stop.hidden = state !== "thinking" && state !== "streaming";
  controls.accept.hidden = state !== "review" && state !== "failed";
  controls.discard.hidden = state !== "review" && state !== "failed";
  controls.accept.disabled = !capture.hasAcceptableChanges();
  controls.status.textContent = ({
    idle: "Agent is idle.",
    capturing: "Agent capture in progress.",
    thinking: "Agent is thinking. Stop is available.",
    streaming: "Agent changes are arriving. Stop is available.",
    review: "Agent response ready. Accept or discard the changes.",
    failed: "Agent connection or response failed. Review any partial response, then accept or discard.",
  })[state];
}
