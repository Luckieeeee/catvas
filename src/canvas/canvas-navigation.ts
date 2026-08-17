import {
  panViewport,
  zoomViewport,
  type CanvasTransform,
  type Point,
} from "./geometry.js";

export interface CanvasNavigationOptions {
  readonly canvas: HTMLCanvasElement;
  readonly getTransform: () => CanvasTransform;
  readonly getFitScale: () => number;
  readonly getDefaultCursor?: () => string;
  readonly setTransform: (transform: CanvasTransform) => void;
  readonly onActivate: (clientPoint: Point) => void;
  readonly onGestureStart?: () => void;
  /** Claims a non-touch primary-pointer gesture, for example to drag a node. */
  readonly onInteractionStart?: (clientPoint: Point, pointerId: number) => boolean;
  readonly onInteractionMove?: (clientPoint: Point, pointerId: number) => void;
  readonly onInteractionEnd?: (clientPoint: Point, pointerId: number) => void;
  readonly onInteractionCancel?: (pointerId: number) => void;
  readonly onHover?: (clientPoint: Point) => void;
  readonly onHoverEnd?: () => void;
}

interface PanGesture {
  readonly pointerId: number;
  lastX: number;
  lastY: number;
}

interface TouchPoint {
  readonly startX: number;
  readonly startY: number;
  x: number;
  y: number;
}

interface PinchGesture {
  readonly distance: number;
  readonly center: Point;
}

const MIN_ZOOM_FACTOR = 0.25;
const MAX_ZOOM_FACTOR = 8;
const TOUCH_TAP_TOLERANCE = 8;

/** Owns mouse and touch gestures that navigate a canvas viewport. */
export class CanvasNavigationController {
  private readonly options: CanvasNavigationOptions;
  private readonly eventController = new AbortController();
  private readonly touchPoints = new Map<number, TouchPoint>();
  private panGesture: PanGesture | undefined;
  private interactionPointerId: number | undefined;
  private pinchGesture: PinchGesture | undefined;
  private touchGesturePinched = false;
  private spacePressed = false;
  private destroyed = false;

  constructor(options: CanvasNavigationOptions) {
    this.options = options;
    options.canvas.style.touchAction = "none";

    const listenerOptions = { signal: this.eventController.signal };
    options.canvas.addEventListener("pointerdown", this.handlePointerDown, listenerOptions);
    options.canvas.addEventListener("pointermove", this.handlePointerMove, listenerOptions);
    options.canvas.addEventListener("pointerup", this.handlePointerUp, listenerOptions);
    options.canvas.addEventListener("pointercancel", this.handlePointerCancel, listenerOptions);
    options.canvas.addEventListener("pointerleave", this.handlePointerLeave, listenerOptions);
    options.canvas.addEventListener("wheel", this.handleWheel, {
      ...listenerOptions,
      passive: false,
    });
    window.addEventListener("keydown", this.handleKeyDown, listenerOptions);
    window.addEventListener("keyup", this.handleKeyUp, listenerOptions);
    window.addEventListener("blur", this.handleWindowBlur, listenerOptions);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.interactionPointerId !== undefined) {
      this.endInteraction(this.interactionPointerId);
    }
    this.endPanGesture();
    for (const pointerId of this.touchPoints.keys()) {
      this.setPointerCapture(pointerId, false);
    }
    this.touchPoints.clear();
    this.eventController.abort();
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      return;
    }
    if (event.pointerType === "touch") {
      this.beginTouch(event);
      return;
    }
    if (this.spacePressed) {
      this.options.onGestureStart?.();
      this.panGesture = {
        pointerId: event.pointerId,
        lastX: event.clientX,
        lastY: event.clientY,
      };
      this.setPointerCapture(event.pointerId, true);
      this.updateCursor();
      event.preventDefault();
      return;
    }
    if (this.options.onInteractionStart?.(
      clientPoint(event),
      event.pointerId,
    )) {
      this.interactionPointerId = event.pointerId;
      this.setPointerCapture(event.pointerId, true);
      event.preventDefault();
      return;
    }
    this.options.onActivate(clientPoint(event));
    event.preventDefault();
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (event.pointerType === "touch") {
      const point = this.touchPoints.get(event.pointerId);
      if (point === undefined) {
        return;
      }
      const local = this.clientToLocal(event.clientX, event.clientY);
      point.x = local.x;
      point.y = local.y;
      this.updatePinch();
      event.preventDefault();
      return;
    }

    if (this.interactionPointerId === event.pointerId) {
      this.options.onInteractionMove?.(
        clientPoint(event),
        event.pointerId,
      );
      event.preventDefault();
      return;
    }

    const pan = this.panGesture;
    if (pan === undefined) {
      if (!this.spacePressed) {
        this.options.onHover?.(clientPoint(event));
      }
      return;
    }
    if (pan.pointerId !== event.pointerId) {
      return;
    }
    const deltaX = event.clientX - pan.lastX;
    const deltaY = event.clientY - pan.lastY;
    pan.lastX = event.clientX;
    pan.lastY = event.clientY;
    const transform = this.options.getTransform();
    this.options.setTransform(panViewport(
      transform,
      -deltaX / transform.scale,
      -deltaY / transform.scale,
    ));
    event.preventDefault();
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (event.pointerType === "touch") {
      this.endTouch(event, true);
      return;
    }
    if (this.endInteraction(event.pointerId, clientPoint(event))) {
      event.preventDefault();
      return;
    }
    if (this.endPanGesture(event.pointerId)) {
      event.preventDefault();
    }
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    if (event.pointerType === "touch") {
      this.endTouch(event, false);
      return;
    }
    if (this.endInteraction(event.pointerId)) {
      return;
    }
    this.endPanGesture(event.pointerId);
  };

  private readonly handlePointerLeave = (event: PointerEvent): void => {
    if (
      event.pointerType !== "touch" &&
      this.interactionPointerId === undefined &&
      this.panGesture === undefined &&
      !this.spacePressed
    ) {
      this.options.onHoverEnd?.();
    }
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    this.options.onGestureStart?.();
    if (event.ctrlKey) {
      this.zoomAt(Math.exp(-event.deltaY * 0.01), this.clientToLocal(event.clientX, event.clientY));
    } else {
      const transform = this.options.getTransform();
      this.options.setTransform(panViewport(
        transform,
        event.deltaX / transform.scale,
        event.deltaY / transform.scale,
      ));
    }
    event.preventDefault();
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (
      event.key !== " " ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      isEditableTarget(event.target)
    ) {
      return;
    }
    if (!event.repeat) {
      this.spacePressed = true;
      this.updateCursor();
    }
    event.preventDefault();
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    if (event.key !== " ") {
      return;
    }
    this.releaseSpace();
    if (!isEditableTarget(event.target)) {
      event.preventDefault();
    }
  };

  private readonly handleWindowBlur = (): void => {
    this.releaseSpace();
  };

  private releaseSpace(): void {
    this.spacePressed = false;
    if (!this.endPanGesture()) {
      this.updateCursor();
    }
  }

  private beginTouch(event: PointerEvent): void {
    const local = this.clientToLocal(event.clientX, event.clientY);
    if (this.touchPoints.size === 0) {
      this.options.onGestureStart?.();
      this.touchGesturePinched = false;
    }
    this.touchPoints.set(event.pointerId, {
      startX: local.x,
      startY: local.y,
      x: local.x,
      y: local.y,
    });
    this.setPointerCapture(event.pointerId, true);
    if (this.touchPoints.size >= 2) {
      this.touchGesturePinched = true;
    }
    this.syncPinchGesture();
    event.preventDefault();
  }

  private updatePinch(): void {
    if (this.touchPoints.size < 2) {
      return;
    }
    const current = this.getPinchMetrics();
    const previous = this.pinchGesture;
    this.pinchGesture = current;
    this.touchGesturePinched = true;
    if (previous === undefined || previous.distance === 0) {
      return;
    }

    let next = this.getZoomedTransform(
      this.options.getTransform(),
      current.distance / previous.distance,
      previous.center,
    );
    next = panViewport(
      next,
      -(current.center.x - previous.center.x) / next.scale,
      -(current.center.y - previous.center.y) / next.scale,
    );
    this.options.setTransform(next);
  }

  private endTouch(event: PointerEvent, allowTap: boolean): void {
    const point = this.touchPoints.get(event.pointerId);
    if (point === undefined) {
      return;
    }
    const tap =
      allowTap &&
      !this.touchGesturePinched &&
      this.touchPoints.size === 1 &&
      Math.hypot(point.x - point.startX, point.y - point.startY) <= TOUCH_TAP_TOLERANCE;

    this.touchPoints.delete(event.pointerId);
    this.setPointerCapture(event.pointerId, false);
    this.syncPinchGesture();
    if (this.touchPoints.size === 0) {
      this.touchGesturePinched = false;
    }
    if (tap) {
      this.options.onActivate(clientPoint(event));
    }
    event.preventDefault();
  }

  private getPinchMetrics(): PinchGesture {
    const points = Array.from(this.touchPoints.values());
    const first = points[0];
    const second = points[1];
    if (first === undefined || second === undefined) {
      throw new Error("A pinch requires two touch points");
    }
    return {
      distance: Math.hypot(second.x - first.x, second.y - first.y),
      center: {
        x: (first.x + second.x) / 2,
        y: (first.y + second.y) / 2,
      },
    };
  }

  private zoomAt(requestedFactor: number, anchor: Point): void {
    const transform = this.options.getTransform();
    const next = this.getZoomedTransform(transform, requestedFactor, anchor);
    if (next.scale !== transform.scale) {
      this.options.setTransform(next);
    }
  }

  private getZoomedTransform(
    transform: CanvasTransform,
    requestedFactor: number,
    anchor: Point,
  ): CanvasTransform {
    const fitScale = this.options.getFitScale();
    const minimum = fitScale * MIN_ZOOM_FACTOR;
    const maximum = fitScale * MAX_ZOOM_FACTOR;
    const target = Math.min(maximum, Math.max(minimum, transform.scale * requestedFactor));
    return zoomViewport(transform, target / transform.scale, anchor);
  }

  private clientToLocal(clientX: number, clientY: number): Point {
    const rect = this.options.canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  private setPointerCapture(pointerId: number, captured: boolean): void {
    try {
      if (captured) {
        this.options.canvas.setPointerCapture(pointerId);
      } else if (this.options.canvas.hasPointerCapture(pointerId)) {
        this.options.canvas.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture can fail for synthetic or already released pointers.
    }
  }

  private endInteraction(pointerId: number, point?: Point): boolean {
    if (this.interactionPointerId !== pointerId) {
      return false;
    }
    this.interactionPointerId = undefined;
    this.setPointerCapture(pointerId, false);
    if (point === undefined) {
      this.options.onInteractionCancel?.(pointerId);
    } else {
      this.options.onInteractionEnd?.(point, pointerId);
    }
    return true;
  }

  private syncPinchGesture(): void {
    this.pinchGesture = this.touchPoints.size >= 2 ? this.getPinchMetrics() : undefined;
  }

  private endPanGesture(pointerId?: number): boolean {
    const pan = this.panGesture;
    if (pan === undefined || pointerId !== undefined && pan.pointerId !== pointerId) {
      return false;
    }
    this.panGesture = undefined;
    this.setPointerCapture(pan.pointerId, false);
    this.updateCursor();
    return true;
  }

  private updateCursor(): void {
    this.options.canvas.style.cursor = this.panGesture === undefined
      ? this.spacePressed ? "grab" : this.options.getDefaultCursor?.() ?? "text"
      : "grabbing";
  }
}

function clientPoint(event: PointerEvent): Point {
  return { x: event.clientX, y: event.clientY };
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLElement && target.isContentEditable;
}
