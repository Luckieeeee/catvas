import type {
  CanvasTextDocument,
} from "./model.js";
import type {
  EditSession,
  TextCanvasEditor,
} from "./editor-controller.js";
import { CanvasNavigationController } from "./canvas-navigation.js";
import {
  computeFitTransform,
  isPointOnPage,
  resizeViewport,
  screenToWorld,
  worldToScreen,
  zoomViewport,
  type CanvasTransform,
  type Point,
} from "./geometry.js";
import {
  hitTestLabels,
  LABEL_FONT,
  LABEL_FONT_SIZE,
  measureTextBounds,
} from "./text-layout.js";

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
  readonly onChange?: (document: Readonly<CanvasTextDocument>) => void;
}

interface ActiveInput {
  readonly element: HTMLInputElement;
  readonly session: Readonly<EditSession>;
  readonly eventController: AbortController;
  composing: boolean;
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
  private readonly eventController = new AbortController();
  private readonly navigation: CanvasNavigationController;
  private readonly resizeObserver: ResizeObserver;
  private readonly unsubscribe: () => void;
  private transform: CanvasTransform;
  private fitScale = 1;
  private hasSized = false;
  private activeInput: ActiveInput | undefined;
  private destroyed = false;

  constructor(options: CanvasTextRendererOptions) {
    this.canvas = options.canvas;
    this.controller = options.controller;
    this.inputParent = options.inputParent ?? document.body;
    this.backgroundColor = options.backgroundColor ?? "#e6e8ec";
    this.pageColor = options.pageColor ?? "#ffffff";
    this.boundaryColor = options.boundaryColor ?? "#a8adb7";
    this.onChange = options.onChange;

    const context = this.canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D is not available");
    }
    this.context = context;
    this.canvas.style.display = "block";
    this.canvas.tabIndex = this.canvas.tabIndex < 0 ? 0 : this.canvas.tabIndex;
    this.canvas.setAttribute(
      "aria-label",
      "Text canvas. Click to create or edit a label. Hold Space and drag to pan; pinch to zoom.",
    );

    const page = this.controller.getSnapshot().page;
    this.transform = computeFitTransform(1, 1, page.width, page.height);
    this.unsubscribe = this.controller.subscribe((event) => {
      if (event.type === "edit-session-change") {
        if (event.reason === "begin") {
          this.showInput(event.session);
        } else {
          this.finishActiveInput("remove");
        }
      }
      this.render(event.snapshot);
      this.onChange?.(event.snapshot);
    });

    this.navigation = new CanvasNavigationController({
      canvas: this.canvas,
      getTransform: () => this.transform,
      getFitScale: () => this.fitScale,
      setTransform: (transform) => this.setViewportTransform(transform),
      onActivate: ({ x, y }) => this.activateAtClientPoint(x, y),
      onGestureStart: () => this.finishActiveInput("commit"),
    });

    const listenerOptions = { signal: this.eventController.signal };
    window.addEventListener("keydown", this.handleKeyDown, listenerOptions);
    window.addEventListener("resize", this.resize, listenerOptions);
    window.addEventListener("scroll", this.positionInput, {
      ...listenerOptions,
      capture: true,
    });
    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(this.canvas);
    this.resize();
    this.onChange?.(this.controller.getSnapshot());
  }

  getTransform(): CanvasTransform {
    return { ...this.transform };
  }

  render(documentSnapshot = this.controller.getSnapshot()): void {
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

    this.applyLabelStyle();
    const editingId = this.activeInput?.session.kind === "edit"
      ? this.activeInput.session.id
      : undefined;
    for (const node of documentSnapshot.nodes) {
      if (node.id === editingId) {
        continue;
      }
      const bounds = measureTextBounds(this.context, node);
      this.context.fillText(node.text, node.x, bounds.baseline);
    }
  }

  undo(): void {
    this.finishActiveInput("commit");
    this.controller.undo();
  }

  redo(): void {
    this.finishActiveInput("commit");
    this.controller.redo();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.finishActiveInput("remove");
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
    const page = this.controller.getSnapshot().page;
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
    this.finishActiveInput("commit");
    const local = this.clientToLocal(clientX, clientY);
    const world = screenToWorld(local, this.transform);
    if (!isPointOnPage(world, this.transform)) {
      return;
    }
    this.applyLabelStyle();
    const hit = hitTestLabels(this.context, this.controller.getSnapshot().nodes, world);
    if (hit === undefined) {
      this.controller.beginCreate(world.x, world.y);
    } else {
      this.controller.beginEdit(hit.id);
    }
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    const isMac = navigator.platform.toLowerCase().includes("mac");
    const modifier = isMac
      ? event.metaKey
      : event.ctrlKey;
    const key = event.key.toLowerCase();
    const supportedKey = isMac ? key === "z" : key === "z" || key === "y";
    if (!modifier || event.altKey || !supportedKey) {
      return;
    }
    const redo = !isMac && key === "y" || key === "z" && event.shiftKey;
    event.preventDefault();
    if (redo) {
      this.redo();
    } else {
      this.undo();
    }
  };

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
    this.positionInput();
  }

  private showInput(session: Readonly<EditSession>): void {
    this.finishActiveInput("remove");
    const element = document.createElement("input");
    element.type = "text";
    element.value = session.text;
    element.className = "canvas-text-input";
    element.setAttribute(
      "aria-label",
      session.kind === "create" ? "New canvas label" : "Edit canvas label",
    );
    Object.assign(element.style, {
      position: "fixed",
      zIndex: "2147483647",
      margin: "0",
      padding: "0",
      border: "1px solid #2563eb",
      borderRadius: "2px",
      outline: "2px solid rgba(37, 99, 235, 0.22)",
      background: "white",
      color: "#111827",
      fontFamily: "sans-serif",
      fontWeight: "400",
      textAlign: "left",
      transformOrigin: "top left",
      boxSizing: "content-box",
    });
    const eventController = new AbortController();
    const active: ActiveInput = { element, session, eventController, composing: false };
    this.activeInput = active;
    const listenerOptions = { signal: eventController.signal };
    element.addEventListener("input", this.sizeInput, listenerOptions);
    element.addEventListener("keydown", this.handleInputKeyDown, listenerOptions);
    element.addEventListener("blur", this.handleInputBlur, listenerOptions);
    element.addEventListener("compositionstart", this.handleCompositionStart, listenerOptions);
    element.addEventListener("compositionend", this.handleCompositionEnd, listenerOptions);
    this.inputParent.append(element);
    this.positionInput();
    element.focus({ preventScroll: true });
    element.select();
  }

  private readonly handleInputKeyDown = (event: KeyboardEvent): void => {
    const active = this.activeInput;
    if (active === undefined || event.target !== active.element) {
      return;
    }
    if (event.key === "Enter" && !event.isComposing && !active.composing) {
      event.preventDefault();
      this.finishActiveInput("commit");
    } else if (event.key === "Escape") {
      event.preventDefault();
      this.finishActiveInput("cancel");
    }
  };

  private readonly handleInputBlur = (event: FocusEvent): void => {
    if (this.activeInput?.element === event.target) {
      this.finishActiveInput("commit");
    }
  };

  private readonly handleCompositionStart = (): void => {
    if (this.activeInput !== undefined) {
      this.activeInput.composing = true;
    }
  };

  private readonly handleCompositionEnd = (): void => {
    if (this.activeInput !== undefined) {
      this.activeInput.composing = false;
    }
  };

  private readonly sizeInput = (): void => {
    const active = this.activeInput;
    if (active === undefined) {
      return;
    }
    this.applyLabelStyle();
    const measured = this.context.measureText(active.element.value || " ").width;
    active.element.style.width = `${Math.max(24, measured * this.transform.scale + 8)}px`;
  };

  private readonly positionInput = (): void => {
    const active = this.activeInput;
    if (active === undefined) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const point = worldToScreen(active.session, this.transform);
    active.element.style.left = `${rect.left + point.x}px`;
    active.element.style.top = `${rect.top + point.y}px`;
    active.element.style.fontSize = `${LABEL_FONT_SIZE * this.transform.scale}px`;
    active.element.style.height = `${LABEL_FONT_SIZE * this.transform.scale}px`;
    this.sizeInput();
  };

  private finishActiveInput(action: "commit" | "cancel" | "remove"): void {
    const active = this.activeInput;
    if (active === undefined) {
      return;
    }
    this.activeInput = undefined;
    active.eventController.abort();
    active.element.remove();
    if (action === "commit") {
      this.controller.commitEdit(active.element.value);
    } else if (action === "cancel") {
      this.controller.cancelEdit();
    }
  }

  private applyLabelStyle(): void {
    this.context.font = LABEL_FONT;
    this.context.fontKerning = "normal";
    this.context.textAlign = "left";
    this.context.textBaseline = "alphabetic";
    this.context.fillStyle = "#111827";
  }
}

function getDevicePixelRatio(): number {
  return Math.max(1, Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1);
}
