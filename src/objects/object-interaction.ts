import type { EditSession, TextCanvasEditor } from "../editor/editor-controller.js";
import type { CanvasNode } from "../document/model.js";
import {
  MAX_OBJECT_SCALE,
  MIN_OBJECT_SCALE,
} from "../document/model.js";
import { ScaleObjectCommand } from "../editor/object-commands.js";
import {
  isPointOnPage,
  type CanvasTransform,
  type Point,
} from "../canvas/geometry.js";
import { objectTypeFor } from "./canvas-object.js";
import type { CanvasDrawSession, CanvasToolType } from "./canvas-tool.js";
import {
  TextInputController,
  type FinishInputAction,
} from "./text-input-controller.js";

export type { FinishInputAction } from "./text-input-controller.js";

/** Presentation and input services the interaction controller borrows from the renderer. */
export interface ObjectInteractionHost {
  readonly canvas: HTMLCanvasElement;
  readonly controller: TextCanvasEditor;
  readonly inputParent: HTMLElement;
  getTransform(): CanvasTransform;
  getActiveTool(): CanvasToolType;
  clientToWorld(clientX: number, clientY: number): Point;
  hitTest(world: Point): CanvasNode | undefined;
  hitTestResizeHandle(world: Point): CanvasNode | undefined;
  setSelection(id: string | undefined): void;
  applySelectionCursor(): void;
  render(): void;
}

interface ActiveDrag {
  readonly id: string;
  readonly pointerId: number;
  readonly startClient: Point;
  moved: boolean;
}

/** An object being dragged across the page, tracked in world coordinates. */
interface ObjectDrag extends ActiveDrag {
  readonly kind: "move";
  readonly startWorld: Point;
  readonly startNode: Point;
  currentNode: Point;
}

/** A selected text object being uniformly resized from its bottom-right handle. */
interface ObjectResize extends ActiveDrag {
  readonly kind: "resize";
  readonly anchor: Point;
  readonly startDistance: number;
  readonly startScale: number;
  currentScale: number;
}

type Drag = ObjectDrag | ObjectResize;

interface ToolDraw {
  readonly pointerId: number;
  readonly session: CanvasDrawSession;
}

const DRAG_THRESHOLD = 3;

/**
 * Owns object movement and inline editing on behalf of the renderer.
 *
 * Movement is object-agnostic: a drag hit-tests through the host and commits the
 * moved object's own move command, so text is simply one movable object among
 * others. Inline editing drives the controller's edit session for the object
 * under the pointer. Keeping this plumbing here leaves the renderer focused on
 * the viewport, drawing, and history.
 */
export class ObjectInteractionController {
  private readonly host: ObjectInteractionHost;
  private readonly canvas: HTMLCanvasElement;
  private readonly controller: TextCanvasEditor;
  private readonly textInput: TextInputController;
  private drag: Drag | undefined;
  private toolDraw: ToolDraw | undefined;

  constructor(host: ObjectInteractionHost) {
    this.host = host;
    this.canvas = host.canvas;
    this.controller = host.controller;
    this.textInput = new TextInputController(host, host.controller);
  }

  /** True while a drag or inline edit is in progress. */
  isBusy(): boolean {
    return this.drag !== undefined || this.toolDraw !== undefined || this.textInput.isActive();
  }

  isDragging(): boolean {
    return this.drag !== undefined || this.toolDraw !== undefined;
  }

  /** The id of the object being inline-edited, if any. */
  getEditingNodeId(): string | undefined {
    return this.textInput.getEditingNodeId();
  }

  /** Applies any in-progress drag offset to a node so it renders under the pointer. */
  presentNode(node: Readonly<CanvasNode>): Readonly<CanvasNode> {
    const drag = this.drag;
    if (drag?.id !== node.id) {
      return node;
    }
    return (drag.kind === "move"
      ? { ...node, x: drag.currentNode.x, y: drag.currentNode.y }
      : { ...node, scale: drag.currentScale }) as CanvasNode;
  }

  getDraftNode(): Readonly<CanvasNode> | undefined {
    return this.toolDraw?.session.node;
  }

  destroy(): void {
    this.drag = undefined;
    this.toolDraw = undefined;
    this.finishInput("remove");
  }

  // --- movement ---

  beginDrag(clientPoint: Point, pointerId: number): boolean {
    this.finishInput("commit");
    const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
    if (!isPointOnPage(world, this.host.getTransform())) {
      return false;
    }
    const resizeHit = this.host.hitTestResizeHandle(world);
    if (resizeHit !== undefined) {
      const anchor = { x: resizeHit.x, y: resizeHit.y };
      const startScale = objectScale(resizeHit);
      this.drag = {
        kind: "resize",
        id: resizeHit.id,
        pointerId,
        startClient: clientPoint,
        anchor,
        startDistance: Math.max(1, Math.hypot(world.x - anchor.x, world.y - anchor.y)),
        startScale,
        currentScale: startScale,
        moved: false,
      };
      this.canvas.style.cursor = "nwse-resize";
      return true;
    }
    const hit = this.host.hitTest(world);
    if (hit === undefined) {
      const tool = this.host.getActiveTool();
      const session = tool.beginDraw?.(world);
      if (session === undefined) return false;
      this.host.setSelection(undefined);
      this.toolDraw = { pointerId, session };
      this.canvas.style.cursor = tool.cursor;
      this.host.render();
      return true;
    }
    this.host.setSelection(hit.id);
    this.drag = {
      kind: "move",
      id: hit.id,
      pointerId,
      startClient: clientPoint,
      startWorld: world,
      startNode: { x: hit.x, y: hit.y },
      currentNode: { x: hit.x, y: hit.y },
      moved: false,
    };
    return true;
  }

  updateDrag(clientPoint: Point, pointerId: number): void {
    const toolDraw = this.toolDraw;
    if (toolDraw?.pointerId === pointerId) {
      const transform = this.host.getTransform();
      const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
      if (toolDraw.session.update(world, transform)) {
        this.host.render();
      }
      return;
    }
    const drag = this.drag;
    if (drag === undefined || drag.pointerId !== pointerId) {
      return;
    }
    if (!drag.moved && Math.hypot(
      clientPoint.x - drag.startClient.x,
      clientPoint.y - drag.startClient.y,
    ) < DRAG_THRESHOLD) {
      return;
    }
    drag.moved = true;
    const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
    if (drag.kind === "resize") {
      const distance = Math.hypot(world.x - drag.anchor.x, world.y - drag.anchor.y);
      drag.currentScale = clamp(
        drag.startScale * distance / drag.startDistance,
        MIN_OBJECT_SCALE,
        MAX_OBJECT_SCALE,
      );
      this.canvas.style.cursor = "nwse-resize";
    } else {
      const transform = this.host.getTransform();
      drag.currentNode = {
        x: clamp(drag.startNode.x + world.x - drag.startWorld.x, 0, transform.pageWidth),
        y: clamp(drag.startNode.y + world.y - drag.startWorld.y, 0, transform.pageHeight),
      };
      this.canvas.style.cursor = "grabbing";
    }
    this.host.render();
  }

  endDrag(clientPoint: Point, pointerId: number): void {
    this.updateDrag(clientPoint, pointerId);
    const toolDraw = this.toolDraw;
    if (toolDraw?.pointerId === pointerId) {
      this.toolDraw = undefined;
      this.host.setSelection(toolDraw.session.commit(this.controller));
      this.host.applySelectionCursor();
      return;
    }
    const drag = this.releaseDrag(pointerId);
    if (drag === undefined) {
      return;
    }
    if (drag.moved) {
      const node = this.controller.getSnapshot().nodes.find((candidate) => candidate.id === drag.id);
      if (node !== undefined) {
        const command = drag.kind === "resize"
          ? new ScaleObjectCommand(drag.id, drag.currentScale)
          : objectTypeFor(node).createMoveCommand(
            drag.id,
            drag.currentNode.x,
            drag.currentNode.y,
          );
        this.controller.execute(command);
      }
    } else {
      this.host.render();
    }
  }

  cancelDrag(pointerId: number): void {
    if (this.toolDraw?.pointerId === pointerId) {
      this.toolDraw = undefined;
      this.host.applySelectionCursor();
      this.host.render();
      return;
    }
    if (this.releaseDrag(pointerId) === undefined) {
      return;
    }
    this.host.render();
  }

  private releaseDrag(pointerId: number): Drag | undefined {
    const drag = this.drag;
    if (drag === undefined || drag.pointerId !== pointerId) {
      return undefined;
    }
    this.clearDrag();
    this.host.applySelectionCursor();
    return drag;
  }

  /** Silently discards drag state, e.g. when the dragged object is removed. */
  clearDrag(): void {
    this.drag = undefined;
    this.toolDraw = undefined;
  }

  // --- inline editing ---

  showInput(session: Readonly<EditSession>): void {
    this.textInput.show(session);
    this.finishInput("remove");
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
      minWidth: "0",
      minHeight: "0",
      padding: `${TEXT_BOX_PADDING_SCREEN}px`,
      border: `${TEXT_BOX_BORDER_SCREEN}px solid ${TEXT_BOX_BORDER_COLOR}`,
      borderRadius: `${TEXT_BOX_RADIUS_SCREEN}px`,
      outline: `${TEXT_BOX_OUTLINE_SCREEN}px solid ${TEXT_BOX_OUTLINE_COLOR}`,
      background: TEXT_BOX_BACKGROUND_COLOR,
      color: LABEL_TEXT_COLOR,
      fontFamily: "sans-serif",
      fontWeight: "400",
      lineHeight: "normal",
      textAlign: "left",
      transformOrigin: "top left",
      boxSizing: "content-box",
      appearance: "none",
    });
    const eventController = new AbortController();
    const active: ActiveInput = { element, session, eventController, composing: false };
    this.activeInput = active;
    const listenerOptions = { signal: eventController.signal };
    element.addEventListener("input", this.refreshInput, listenerOptions);
    element.addEventListener("keydown", this.handleInputKeyDown, listenerOptions);
    element.addEventListener("blur", this.handleInputBlur, listenerOptions);
    element.addEventListener("compositionstart", this.handleComposition, listenerOptions);
    element.addEventListener("compositionend", this.handleComposition, listenerOptions);
    this.inputParent.append(element);
    this.reposition();
    element.focus({ preventScroll: true });
    element.select();
  }

  /** Repositions the inline editor after the viewport or page scroll changes. */
  reposition(): void {
    this.textInput.reposition();
  }

  private readonly refreshInput = (): void => {
    const active = this.activeInput;
    if (active === undefined) {
      return;
    }
    const transform = this.host.getTransform();
    const rect = this.canvas.getBoundingClientRect();
    const point = worldToScreen(active.session, transform);
    active.element.style.left = `${
      rect.left + point.x - TEXT_BOX_PADDING_SCREEN - TEXT_BOX_BORDER_SCREEN
    }px`;
    active.element.style.top = `${
      rect.top + point.y - TEXT_BOX_PADDING_SCREEN - TEXT_BOX_BORDER_SCREEN
    }px`;
    const objectScale = textScale(active.session);
    active.element.style.fontSize = `${LABEL_FONT_SIZE * objectScale * transform.scale}px`;
    const bounds = textObject.measureBox(
      { ...active.session, text: active.element.value },
      transform.scale,
    );
    active.element.style.width = `${bounds.contentWidth * transform.scale}px`;
    active.element.style.height = `${bounds.contentHeight * transform.scale}px`;
  };

  finishInput(action: FinishInputAction): void {
    this.textInput.finish(action);
  }
}

function objectScale(node: Readonly<CanvasNode>): number {
  return node.scale ?? 1;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
