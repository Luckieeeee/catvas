import type { EditSession, TextCanvasEditor } from "../editor/editor-controller.js";
import type { TextNode } from "../document/model.js";
import {
  isPointOnPage,
  worldToScreen,
  type CanvasTransform,
  type Point,
} from "../canvas/geometry.js";
import { LABEL_FONT_SIZE } from "./text-layout.js";
import {
  LABEL_TEXT_COLOR,
  objectTypeFor,
  TEXT_BOX_BACKGROUND_COLOR,
  TEXT_BOX_BORDER_COLOR,
  TEXT_BOX_BORDER_SCREEN,
  TEXT_BOX_OUTLINE_COLOR,
  TEXT_BOX_OUTLINE_SCREEN,
  TEXT_BOX_PADDING_SCREEN,
  TEXT_BOX_RADIUS_SCREEN,
  textObject,
} from "./text-object.js";

/** Presentation and input services the interaction controller borrows from the renderer. */
export interface ObjectInteractionHost {
  readonly canvas: HTMLCanvasElement;
  readonly context: CanvasRenderingContext2D;
  readonly controller: TextCanvasEditor;
  readonly inputParent: HTMLElement;
  getTransform(): CanvasTransform;
  clientToWorld(clientX: number, clientY: number): Point;
  hitTest(world: Point): TextNode | undefined;
  setSelection(id: string | undefined): void;
  applySelectionCursor(): void;
  render(): void;
}

/** How an active inline edit should be resolved when it ends. */
export type FinishInputAction = "commit" | "cancel" | "remove";

/** An object being dragged across the page, tracked in world coordinates. */
interface ObjectDrag {
  readonly id: string;
  readonly pointerId: number;
  readonly startClient: Point;
  readonly startWorld: Point;
  readonly startNode: Point;
  currentNode: Point;
  moved: boolean;
}

interface ActiveInput {
  readonly element: HTMLInputElement;
  readonly session: Readonly<EditSession>;
  readonly eventController: AbortController;
  composing: boolean;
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
  private readonly context: CanvasRenderingContext2D;
  private readonly controller: TextCanvasEditor;
  private readonly inputParent: HTMLElement;
  private drag: ObjectDrag | undefined;
  private activeInput: ActiveInput | undefined;

  constructor(host: ObjectInteractionHost) {
    this.host = host;
    this.canvas = host.canvas;
    this.context = host.context;
    this.controller = host.controller;
    this.inputParent = host.inputParent;
  }

  /** True while a drag or inline edit is in progress. */
  isBusy(): boolean {
    return this.drag !== undefined || this.activeInput !== undefined;
  }

  isDragging(): boolean {
    return this.drag !== undefined;
  }

  /** The id of the object being inline-edited, if any. */
  getEditingNodeId(): string | undefined {
    return this.activeInput?.session.kind === "edit" ? this.activeInput.session.id : undefined;
  }

  /** Applies any in-progress drag offset to a node so it renders under the pointer. */
  presentNode(node: Readonly<TextNode>): Readonly<TextNode> {
    const drag = this.drag;
    return drag?.id === node.id
      ? { ...node, x: drag.currentNode.x, y: drag.currentNode.y }
      : node;
  }

  destroy(): void {
    this.drag = undefined;
    this.finishInput("remove");
  }

  // --- movement ---

  beginDrag(clientPoint: Point, pointerId: number): boolean {
    this.finishInput("commit");
    const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
    if (!isPointOnPage(world, this.host.getTransform())) {
      return false;
    }
    const hit = this.host.hitTest(world);
    if (hit === undefined) {
      return false;
    }
    this.host.setSelection(hit.id);
    this.drag = {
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
    const transform = this.host.getTransform();
    const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
    drag.currentNode = {
      x: clamp(drag.startNode.x + world.x - drag.startWorld.x, 0, transform.pageWidth),
      y: clamp(drag.startNode.y + world.y - drag.startWorld.y, 0, transform.pageHeight),
    };
    this.canvas.style.cursor = "grabbing";
    this.host.render();
  }

  endDrag(clientPoint: Point, pointerId: number): void {
    const drag = this.drag;
    if (drag === undefined || drag.pointerId !== pointerId) {
      return;
    }
    this.updateDrag(clientPoint, pointerId);
    this.drag = undefined;
    this.canvas.style.cursor = "move";
    if (drag.moved) {
      const node = this.controller.getSnapshot().nodes.find((candidate) => candidate.id === drag.id);
      if (node !== undefined) {
        this.controller.execute(
          objectTypeFor(node).createMoveCommand(drag.id, drag.currentNode.x, drag.currentNode.y),
        );
      }
    } else {
      this.host.render();
    }
  }

  cancelDrag(pointerId: number): void {
    if (this.drag?.pointerId !== pointerId) {
      return;
    }
    this.drag = undefined;
    this.host.applySelectionCursor();
    this.host.render();
  }

  /** Silently discards drag state, e.g. when the dragged object is removed. */
  clearDrag(): void {
    this.drag = undefined;
  }

  // --- inline editing ---

  showInput(session: Readonly<EditSession>): void {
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
      padding: `${TEXT_BOX_PADDING_SCREEN}px`,
      border: `${TEXT_BOX_BORDER_SCREEN}px solid ${TEXT_BOX_BORDER_COLOR}`,
      borderRadius: `${TEXT_BOX_RADIUS_SCREEN}px`,
      outline: `${TEXT_BOX_OUTLINE_SCREEN}px solid ${TEXT_BOX_OUTLINE_COLOR}`,
      background: TEXT_BOX_BACKGROUND_COLOR,
      color: LABEL_TEXT_COLOR,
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
    this.reposition();
    element.focus({ preventScroll: true });
    element.select();
  }

  /** Repositions the inline editor after the viewport or page scroll changes. */
  reposition(): void {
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
    active.element.style.fontSize = `${LABEL_FONT_SIZE * transform.scale}px`;
    active.element.style.height = `${LABEL_FONT_SIZE * transform.scale}px`;
    this.sizeInput();
  }

  finishInput(action: FinishInputAction): void {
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

  private readonly handleInputKeyDown = (event: KeyboardEvent): void => {
    const active = this.activeInput;
    if (active === undefined || event.target !== active.element) {
      return;
    }
    if (event.key === "Enter" && !event.isComposing && !active.composing) {
      event.preventDefault();
      this.finishInput("commit");
    } else if (event.key === "Escape") {
      event.preventDefault();
      this.finishInput("cancel");
    }
  };

  private readonly handleInputBlur = (event: FocusEvent): void => {
    if (this.activeInput?.element === event.target) {
      this.finishInput("commit");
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
    const transform = this.host.getTransform();
    const bounds = textObject.measureBox(
      this.context,
      { x: active.session.x, y: active.session.y, text: active.element.value },
      transform.scale,
    );
    active.element.style.width = `${bounds.contentWidth * transform.scale}px`;
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
