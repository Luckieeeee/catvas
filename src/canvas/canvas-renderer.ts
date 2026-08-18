import type {
  CanvasNode,
  CanvasTextDocument,
} from "../document/model.js";
import type {
  TextCanvasEditor,
} from "../editor/editor-controller.js";
import { CanvasNavigationController } from "./canvas-navigation.js";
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
  canvasToolFor,
  hitTestObjects,
  objectTypeFor,
} from "../objects/core/canvas-object.js";
import { ObjectInteractionController } from "../objects/core/object-interaction.js";
import {
  activateObject,
  type CanvasTool,
  type CanvasToolType,
} from "../objects/core/canvas-tool.js";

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
  readonly onToolChange?: (tool: CanvasTool) => void;
  readonly onChange?: (document: Readonly<CanvasTextDocument>) => void;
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
  private readonly eventController = new AbortController();
  private readonly navigation: CanvasNavigationController;
  private readonly resizeObserver: ResizeObserver;
  private readonly unsubscribe: () => void;
  private readonly interaction: ObjectInteractionController;
  private transform: CanvasTransform;
  private fitScale = 1;
  private hasSized = false;
  private selectedNodeId: string | undefined;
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
    this.activeTool = canvasToolFor(options.initialTool ?? "text");

    const context = this.canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D is not available");
    }
    this.context = context;
    this.canvas.style.display = "block";
    this.canvas.tabIndex = this.canvas.tabIndex < 0 ? 0 : this.canvas.tabIndex;
    this.canvas.setAttribute(
      "aria-label",
      "Canvas. Add text or brush strokes, drag objects to move them, and drag a selected object's bottom-right handle to resize it. Hold Space and drag to pan; pinch to zoom.",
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
      clientToWorld: (clientX, clientY) => this.clientToWorld(clientX, clientY),
      hitTest: (world) => this.hitTestAtWorldPoint(world),
      hitTestResizeHandle: (world) => this.hitTestResizeHandleAtWorldPoint(world),
      setSelection: (id) => this.setSelection(id),
      applySelectionCursor: () => this.applySelectionCursor(),
      render: () => this.render(),
    });
    this.unsubscribe = this.controller.subscribe((event) => {
      this.cachedSnapshot = event.snapshot;
      if (event.type === "edit-session-change") {
        if (event.reason === "begin") {
          if (event.session.kind === "edit") {
            this.selectedNodeId = event.session.id;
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
      onInteractionStart: (point, pointerId) => this.interaction.beginDrag(point, pointerId),
      onInteractionMove: (point, pointerId) => this.interaction.updateDrag(point, pointerId),
      onInteractionEnd: (point, pointerId) => this.interaction.endDrag(point, pointerId),
      onInteractionCancel: (pointerId) => this.interaction.cancelDrag(pointerId),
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
  }

  getTransform(): CanvasTransform {
    return { ...this.transform };
  }

  getSelectedNodeId(): string | undefined {
    return this.selectedNodeId;
  }

  getTool(): CanvasTool {
    return this.activeTool.type;
  }

  setTool(tool: CanvasTool): void {
    const nextTool = canvasToolFor(tool);
    if (nextTool === this.activeTool) return;
    this.interaction.finishInput("commit");
    this.activeTool = nextTool;
    this.applySelectionCursor();
    this.onToolChange?.(nextTool.type);
  }

  selectNode(id: string | undefined): void {
    if (id !== undefined && !this.cachedSnapshot.nodes.some((node) => node.id === id)) {
      throw new RangeError(`No canvas node exists with ID ${JSON.stringify(id)}`);
    }
    this.setSelection(id);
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

    const editingId = this.interaction.getEditingNodeId();
    for (const node of documentSnapshot.nodes) {
      if (node.id === editingId) {
        continue;
      }
      const presented = this.interaction.presentNode(node);
      objectTypeFor(presented).draw(this.context, presented);
    }
    const draftNode = this.interaction.getDraftNode();
    if (draftNode !== undefined) objectTypeFor(draftNode).draw(this.context, draftNode);
    this.drawSelection(documentSnapshot);
  }

  undo(): void {
    this.interaction.finishInput("commit");
    this.controller.undo();
  }

  redo(): void {
    this.interaction.finishInput("commit");
    this.controller.redo();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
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
    if (hit === undefined) {
      this.setSelection(undefined);
      this.activeTool.create?.(this.controller, world);
    } else {
      if (this.selectedNodeId !== hit.id || !activateObject(this.activeTool, this.controller, hit)) {
        this.setSelection(hit.id);
      }
    }
  }

  private readonly handleDoubleClick = (event: MouseEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const world = this.clientToWorld(event.clientX, event.clientY);
    if (this.hitTestResizeHandleAtWorldPoint(world) !== undefined) {
      event.preventDefault();
      return;
    }
    const hit = this.hitTestAtWorldPoint(world);
    if (hit === undefined || !activateObject(objectTypeFor(hit).tool, this.controller, hit)) {
      return;
    }
    this.setSelection(hit.id);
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
    if (event.key === "Enter" && this.selectedNodeId !== undefined) {
      const selected = this.getSelectedNode();
      if (selected !== undefined && activateObject(objectTypeFor(selected).tool, this.controller, selected)) {
        event.preventDefault();
      }
    } else if (event.key === "Escape" && this.selectedNodeId !== undefined) {
      event.preventDefault();
      this.setSelection(undefined);
    }
  };

  private updateHoverCursor(clientPoint: Point): void {
    if (this.interaction.isBusy()) {
      return;
    }
    const world = this.clientToWorld(clientPoint.x, clientPoint.y);
    this.canvas.style.cursor = this.hitTestResizeHandleAtWorldPoint(world) !== undefined
      ? "nwse-resize"
      : this.hitTestAtWorldPoint(world) === undefined ? this.activeTool.cursor : "move";
  }

  private resetHoverCursor(): void {
    if (!this.interaction.isDragging()) {
      this.applySelectionCursor();
    }
  }

  private hitTestAtWorldPoint(point: Point): CanvasNode | undefined {
    const snapshot = this.cachedSnapshot;
    return hitTestObjects(
      snapshot.nodes,
      point,
      this.selectedNodeId,
      this.transform.scale,
    );
  }

  private hitTestResizeHandleAtWorldPoint(point: Point): CanvasNode | undefined {
    if (this.selectedNodeId === undefined) {
      return undefined;
    }
    const selected = this.getSelectedNode();
    return selected !== undefined && objectTypeFor(selected).hitResizeHandle(
      selected,
      point,
      this.transform.scale,
    )
      ? selected
      : undefined;
  }

  private clientToWorld(clientX: number, clientY: number): Point {
    return screenToWorld(this.clientToLocal(clientX, clientY), this.transform);
  }

  private clientToLocal(clientX: number, clientY: number): Point {
    const rect = this.canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  private setViewportTransform(transform: CanvasTransform): void {
    this.transform = transform;
    this.refreshPresentation();
  }

  private refreshPresentation(): void {
    this.render();
    this.interaction.reposition();
  }

  private setSelection(id: string | undefined): void {
    if (this.selectedNodeId === id) {
      return;
    }
    this.selectedNodeId = id;
    this.applySelectionCursor();
    this.render();
  }

  private reconcileSelection(snapshot: Readonly<CanvasTextDocument>): void {
    if (
      this.selectedNodeId !== undefined &&
      !snapshot.nodes.some((node) => node.id === this.selectedNodeId)
    ) {
      this.selectedNodeId = undefined;
      this.interaction.clearDrag();
      this.applySelectionCursor();
    }
  }

  private applySelectionCursor(): void {
    this.canvas.style.cursor = this.defaultCursor();
  }

  private defaultCursor(): string {
    return this.selectedNodeId === undefined ? this.activeTool.cursor : "move";
  }

  private getSelectedNode(
    snapshot: Readonly<CanvasTextDocument> = this.cachedSnapshot,
  ): CanvasNode | undefined {
    return snapshot.nodes.find((node) => node.id === this.selectedNodeId);
  }

  private drawSelection(snapshot: Readonly<CanvasTextDocument>): void {
    if (this.selectedNodeId === undefined) {
      return;
    }
    if (this.interaction.getEditingNodeId() === this.selectedNodeId) {
      return;
    }
    const selected = this.getSelectedNode(snapshot);
    if (selected === undefined) {
      return;
    }
    const presented = this.interaction.presentNode(selected);
    objectTypeFor(presented).drawSelection(this.context, presented, this.transform.scale);
  }
}

function getDevicePixelRatio(): number {
  return Math.max(1, Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1);
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLElement && target.isContentEditable;
}
