import type { EditSession, TextCanvasEditor } from "../../editor/editor-controller.js";
import type { CanvasNode } from "../../document/model.js";
import { MAX_OBJECT_SCALE, MIN_OBJECT_SCALE } from "../../document/model.js";
import { TransformObjectsCommand } from "../../editor/commands/object-commands.js";
import { clamp, isPointOnPage, type CanvasTransform, type Point } from "../../canvas/geometry.js";
import { boundsForPoint, selectionBoundsForNodes, type SelectionBounds } from "./canvas-object.js";
import type { CanvasDrawSession, CanvasToolType } from "./canvas-tool.js";
import { TextInputController, type FinishInputAction } from "../text/text-input-controller.js";

export type { FinishInputAction } from "../text/text-input-controller.js";

export interface ObjectInteractionHost {
  readonly canvas: HTMLCanvasElement;
  readonly controller: TextCanvasEditor;
  readonly inputParent: HTMLElement;
  getTransform(): CanvasTransform;
  getActiveTool(): CanvasToolType;
  getSelection(): readonly CanvasNode[];
  getSelectionBounds(): SelectionBounds | undefined;
  clientToWorld(clientX: number, clientY: number): Point;
  hitTest(world: Point): CanvasNode | undefined;
  hitTestSelectionBox(world: Point): boolean;
  hitTestResizeHandle(world: Point): boolean;
  nodesInBounds(bounds: SelectionBounds): readonly CanvasNode[];
  isNodeLocked(id: string): boolean;
  isRegionLocked(bounds: SelectionBounds): boolean;
  setSelection(ids: readonly string[]): void;
  applySelectionCursor(): void;
  render(): void;
}

interface ActivePointer {
  readonly pointerId: number;
  readonly startClient: Point;
  moved: boolean;
}

interface PresentedTransform {
  readonly id: string;
  readonly startX: number;
  readonly startY: number;
  readonly startScale: number;
  x: number;
  y: number;
  scale: number;
}

interface ObjectMove extends ActivePointer {
  readonly kind: "move";
  readonly startWorld: Point;
  readonly items: PresentedTransform[];
}

interface ObjectResize extends ActivePointer {
  readonly kind: "resize";
  readonly anchor: Point;
  readonly startDistance: number;
  readonly items: PresentedTransform[];
  readonly group: boolean;
}

interface MarqueeSelection extends ActivePointer {
  readonly kind: "marquee";
  readonly startWorld: Point;
  readonly previousIds: readonly string[];
  currentWorld: Point;
}

type Drag = ObjectMove | ObjectResize | MarqueeSelection;

interface ToolDraw {
  readonly pointerId: number;
  readonly session: CanvasDrawSession;
}

const DRAG_THRESHOLD = 3;

/** Owns object drawing, selection transforms, and inline text editing. */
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

  isBusy(): boolean {
    return this.drag !== undefined || this.toolDraw !== undefined || this.textInput.isActive();
  }

  isDragging(): boolean {
    return this.drag !== undefined || this.toolDraw !== undefined;
  }

  getEditingNodeId(): string | undefined {
    return this.textInput.getEditingNodeId();
  }

  presentNode(node: Readonly<CanvasNode>): Readonly<CanvasNode> {
    const drag = this.drag;
    if (drag === undefined || drag.kind === "marquee") return node;
    const item = drag.items.find((candidate) => candidate.id === node.id);
    return item === undefined ? node : {
      ...node,
      x: item.x,
      y: item.y,
      scale: item.scale,
    } as CanvasNode;
  }

  getDraftNode(): Readonly<CanvasNode> | undefined {
    return this.toolDraw?.session.node;
  }

  getMarqueeBounds(): SelectionBounds | undefined {
    const drag = this.drag;
    return drag?.kind === "marquee" && drag.moved
      ? boundsBetween(drag.startWorld, drag.currentWorld)
      : undefined;
  }

  destroy(): void {
    this.drag = undefined;
    this.toolDraw = undefined;
    this.finishInput("remove");
  }

  beginDrag(clientPoint: Point, pointerId: number): boolean {
    this.finishInput("commit");
    const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
    if (!isPointOnPage(world, this.host.getTransform())) return false;

    const selected = this.host.getSelection();
    if (this.host.isRegionLocked(boundsForPoint(world))) return false;
    if (selected.length > 0 && this.host.hitTestResizeHandle(world)) {
      if (selected.some((node) => this.host.isNodeLocked(node.id))) return false;
      this.drag = this.createResize(clientPoint, pointerId, world, selected);
      this.canvas.style.cursor = "nwse-resize";
      return true;
    }

    const tool = this.host.getActiveTool();
    const hit = this.host.hitTest(world);
    if (tool.type === "select") {
      if (hit !== undefined) {
        const moving = selected.some((node) => node.id === hit.id) ? selected : [hit];
        if (moving.some((node) => this.host.isNodeLocked(node.id))) return false;
        this.host.setSelection(moving.map((node) => node.id));
        this.drag = this.createMove(clientPoint, pointerId, world, moving);
        return true;
      }
      if (selected.length > 0 && this.host.hitTestSelectionBox(world)) {
        if (selected.some((node) => this.host.isNodeLocked(node.id))) return false;
        this.drag = this.createMove(clientPoint, pointerId, world, selected);
        return true;
      }
      this.drag = {
        kind: "marquee",
        pointerId,
        startClient: clientPoint,
        startWorld: world,
        currentWorld: world,
        previousIds: selected.map((node) => node.id),
        moved: false,
      };
      this.host.setSelection([]);
      this.canvas.style.cursor = "crosshair";
      return true;
    }

    if (hit !== undefined) {
      if (this.host.isNodeLocked(hit.id)) return false;
      this.host.setSelection([hit.id]);
      this.drag = this.createMove(clientPoint, pointerId, world, [hit]);
      return true;
    }

    const session = tool.beginDraw?.(world);
    if (session === undefined) return false;
    this.host.setSelection([]);
    this.toolDraw = { pointerId, session };
    this.canvas.style.cursor = tool.cursor;
    this.host.render();
    return true;
  }

  updateDrag(clientPoint: Point, pointerId: number): void {
    const toolDraw = this.toolDraw;
    if (toolDraw?.pointerId === pointerId) {
      const transform = this.host.getTransform();
      const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
      if (toolDraw.session.update(world, transform)) this.host.render();
      return;
    }

    const drag = this.drag;
    if (drag === undefined || drag.pointerId !== pointerId) return;
    if (!drag.moved && Math.hypot(
      clientPoint.x - drag.startClient.x,
      clientPoint.y - drag.startClient.y,
    ) < DRAG_THRESHOLD) return;

    drag.moved = true;
    const world = this.host.clientToWorld(clientPoint.x, clientPoint.y);
    if (drag.kind === "marquee") {
      const transform = this.host.getTransform();
      drag.currentWorld = {
        x: clamp(world.x, 0, transform.pageWidth),
        y: clamp(world.y, 0, transform.pageHeight),
      };
      this.host.setSelection(
        this.host.nodesInBounds(boundsBetween(drag.startWorld, drag.currentWorld))
          .map((node) => node.id),
      );
      this.canvas.style.cursor = "crosshair";
      this.host.render();
      return;
    }

    if (drag.kind === "resize") {
      const distance = Math.hypot(world.x - drag.anchor.x, world.y - drag.anchor.y);
      let factor = distance / drag.startDistance;
      for (const item of drag.items) {
        factor = clamp(factor, MIN_OBJECT_SCALE / item.startScale, MAX_OBJECT_SCALE / item.startScale);
      }
      if (drag.group) {
        const transform = this.host.getTransform();
        for (const item of drag.items) {
          const offsetX = item.startX - drag.anchor.x;
          const offsetY = item.startY - drag.anchor.y;
          if (offsetX > 0) factor = Math.min(factor, (transform.pageWidth - drag.anchor.x) / offsetX);
          if (offsetY > 0) factor = Math.min(factor, (transform.pageHeight - drag.anchor.y) / offsetY);
        }
      }
      for (const item of drag.items) {
        item.scale = item.startScale * factor;
        if (drag.group) {
          item.x = drag.anchor.x + (item.startX - drag.anchor.x) * factor;
          item.y = drag.anchor.y + (item.startY - drag.anchor.y) * factor;
        }
      }
      this.canvas.style.cursor = "nwse-resize";
    } else {
      const transform = this.host.getTransform();
      const minimumX = Math.min(...drag.items.map((item) => item.startX));
      const maximumX = Math.max(...drag.items.map((item) => item.startX));
      const minimumY = Math.min(...drag.items.map((item) => item.startY));
      const maximumY = Math.max(...drag.items.map((item) => item.startY));
      const deltaX = clamp(world.x - drag.startWorld.x, -minimumX, transform.pageWidth - maximumX);
      const deltaY = clamp(world.y - drag.startWorld.y, -minimumY, transform.pageHeight - maximumY);
      for (const item of drag.items) {
        item.x = item.startX + deltaX;
        item.y = item.startY + deltaY;
      }
      this.canvas.style.cursor = "grabbing";
    }
    this.host.render();
  }

  endDrag(clientPoint: Point, pointerId: number): void {
    this.updateDrag(clientPoint, pointerId);
    const toolDraw = this.toolDraw;
    if (toolDraw?.pointerId === pointerId) {
      this.toolDraw = undefined;
      const bounds = selectionBoundsForNodes([toolDraw.session.node], this.host.getTransform().scale);
      if (bounds !== undefined && this.host.isRegionLocked(bounds)) {
        this.host.setSelection([]);
        this.host.applySelectionCursor();
        this.host.render();
        return;
      }
      const id = toolDraw.session.commit(this.controller);
      this.host.setSelection(toolDraw.session.selectOnCommit === false || id === undefined ? [] : [id]);
      this.host.applySelectionCursor();
      return;
    }

    const drag = this.releaseDrag(pointerId);
    if (drag === undefined) return;
    if (!drag.moved || drag.kind === "marquee") {
      this.host.render();
      return;
    }
    const transformed = this.host.getSelection().map((node) => {
      const item = drag.items.find((candidate) => candidate.id === node.id);
      return item === undefined ? node : { ...node, x: item.x, y: item.y, scale: item.scale } as CanvasNode;
    });
    const transformedBounds = selectionBoundsForNodes(transformed, this.host.getTransform().scale);
    if (transformedBounds !== undefined && this.host.isRegionLocked(transformedBounds)) {
      this.host.render();
      return;
    }
    this.controller.execute(new TransformObjectsCommand(drag.items.map((item) => drag.kind === "move"
      ? { id: item.id, x: item.x, y: item.y }
      : drag.group
        ? { id: item.id, x: item.x, y: item.y, scale: item.scale }
        : { id: item.id, scale: item.scale })));
  }

  cancelDrag(pointerId: number): void {
    if (this.toolDraw?.pointerId === pointerId) {
      this.toolDraw = undefined;
      this.host.applySelectionCursor();
      this.host.render();
      return;
    }
    const drag = this.releaseDrag(pointerId);
    if (drag === undefined) return;
    if (drag.kind === "marquee") this.host.setSelection(drag.previousIds);
    this.host.render();
  }

  private createMove(clientPoint: Point, pointerId: number, world: Point, nodes: readonly CanvasNode[]): ObjectMove {
    return {
      kind: "move",
      pointerId,
      startClient: clientPoint,
      startWorld: world,
      items: transformsFor(nodes),
      moved: false,
    };
  }

  private createResize(clientPoint: Point, pointerId: number, world: Point, nodes: readonly CanvasNode[]): ObjectResize {
    const group = nodes.length > 1;
    const bounds = this.host.getSelectionBounds();
    const only = nodes[0];
    if (bounds === undefined || only === undefined) throw new Error("Resize requires a selection");
    const anchor = group ? { x: bounds.left, y: bounds.top } : { x: only.x, y: only.y };
    return {
      kind: "resize",
      pointerId,
      startClient: clientPoint,
      anchor,
      startDistance: Math.max(1, Math.hypot(world.x - anchor.x, world.y - anchor.y)),
      items: transformsFor(nodes),
      group,
      moved: false,
    };
  }

  private releaseDrag(pointerId: number): Drag | undefined {
    const drag = this.drag;
    if (drag === undefined || drag.pointerId !== pointerId) return undefined;
    this.clearDrag();
    this.host.applySelectionCursor();
    return drag;
  }

  clearDrag(): void {
    this.drag = undefined;
    this.toolDraw = undefined;
  }

  showInput(session: Readonly<EditSession>): void {
    this.textInput.show(session);
  }

  reposition(): void {
    this.textInput.reposition();
  }

  finishInput(action: FinishInputAction): void {
    this.textInput.finish(action);
  }
}

function transformsFor(nodes: readonly CanvasNode[]): PresentedTransform[] {
  return nodes.map((node) => ({
    id: node.id,
    startX: node.x,
    startY: node.y,
    startScale: node.scale ?? 1,
    x: node.x,
    y: node.y,
    scale: node.scale ?? 1,
  }));
}

function boundsBetween(start: Point, end: Point): SelectionBounds {
  return {
    left: Math.min(start.x, end.x),
    top: Math.min(start.y, end.y),
    right: Math.max(start.x, end.x),
    bottom: Math.max(start.y, end.y),
  };
}
