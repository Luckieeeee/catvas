import type {
  CanvasTextDocument,
  TextNode,
} from "./model.js";
import type {
  EditSession,
  TextCanvasEditor,
} from "./editor-controller.js";

export const LABEL_FONT_SIZE = 64;
export const LABEL_FONT = `${LABEL_FONT_SIZE}px sans-serif`;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface CanvasFitTransform {
  readonly scale: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
}

export interface TextBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly baseline: number;
}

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

export function computeFitTransform(
  viewportWidth: number,
  viewportHeight: number,
  pageWidth: number,
  pageHeight: number,
): CanvasFitTransform {
  for (const [name, value] of Object.entries({
    viewportWidth,
    viewportHeight,
    pageWidth,
    pageHeight,
  })) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive finite number`);
    }
  }
  const scale = Math.min(viewportWidth / pageWidth, viewportHeight / pageHeight);
  return {
    scale,
    offsetX: (viewportWidth - pageWidth * scale) / 2,
    offsetY: (viewportHeight - pageHeight * scale) / 2,
    viewportWidth,
    viewportHeight,
    pageWidth,
    pageHeight,
  };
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

export function worldToScreen(point: Point, transform: CanvasFitTransform): Point {
  return {
    x: transform.offsetX + point.x * transform.scale,
    y: transform.offsetY + point.y * transform.scale,
  };
}

export function screenToWorld(point: Point, transform: CanvasFitTransform): Point {
  return {
    x: (point.x - transform.offsetX) / transform.scale,
    y: (point.y - transform.offsetY) / transform.scale,
  };
}

export function isPointOnPage(point: Point, transform: CanvasFitTransform): boolean {
  return (
    point.x >= 0 &&
    point.y >= 0 &&
    point.x <= transform.pageWidth &&
    point.y <= transform.pageHeight
  );
}

export function measureTextBounds(
  context: Pick<CanvasRenderingContext2D, "measureText">,
  node: Pick<TextNode, "x" | "y" | "text">,
): TextBounds {
  const metrics = context.measureText(node.text);
  const ascent = finiteMetric(metrics.actualBoundingBoxAscent, LABEL_FONT_SIZE * 0.8);
  const descent = finiteMetric(metrics.actualBoundingBoxDescent, LABEL_FONT_SIZE * 0.2);
  const leftBearing = finiteMetric(metrics.actualBoundingBoxLeft, 0);
  const rightBearing = finiteMetric(metrics.actualBoundingBoxRight, metrics.width);
  return {
    left: node.x - leftBearing,
    top: node.y,
    right: node.x + rightBearing,
    bottom: node.y + ascent + descent,
    baseline: node.y + ascent,
  };
}

export function hitTestLabels(
  context: Pick<CanvasRenderingContext2D, "measureText">,
  nodes: readonly TextNode[],
  point: Point,
): TextNode | undefined {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node === undefined) {
      continue;
    }
    const bounds = measureTextBounds(context, node);
    if (
      point.x >= bounds.left &&
      point.x <= bounds.right &&
      point.y >= bounds.top &&
      point.y <= bounds.bottom
    ) {
      return node;
    }
  }
  return undefined;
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
  private readonly resizeObserver: ResizeObserver;
  private readonly unsubscribe: () => void;
  private transform: CanvasFitTransform;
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
    this.canvas.style.touchAction = "manipulation";
    this.canvas.tabIndex = this.canvas.tabIndex < 0 ? 0 : this.canvas.tabIndex;
    this.canvas.setAttribute("aria-label", "Text canvas. Click to create or edit a label.");

    this.transform = computeFitTransform(1, 1, 4096, 4096);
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

    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    window.addEventListener("keydown", this.handleKeyDown);
    window.addEventListener("resize", this.resize);
    window.addEventListener("scroll", this.positionInput, true);
    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(this.canvas);
    this.resize();
    this.onChange?.(this.controller.getSnapshot());
  }

  getTransform(): CanvasFitTransform {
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
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    window.removeEventListener("keydown", this.handleKeyDown);
    window.removeEventListener("resize", this.resize);
    window.removeEventListener("scroll", this.positionInput, true);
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
    this.transform = computeFitTransform(width, height, page.width, page.height);
    this.render();
    this.positionInput();
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      return;
    }
    this.finishActiveInput("commit");
    const rect = this.canvas.getBoundingClientRect();
    const world = screenToWorld(
      { x: event.clientX - rect.left, y: event.clientY - rect.top },
      this.transform,
    );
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
    event.preventDefault();
  };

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

function finiteMetric(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function getDevicePixelRatio(): number {
  return Math.max(1, Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1);
}
