import {
  type CanvasNode,
  type EditorState,
  type ObjectNodeChanges,
  TEXT_NODE_STYLE_KEYS,
  type TextNodeChanges,
  addNode,
  editNode,
  findNode,
  insertNode,
  removeNode,
} from "../../document/model.js";
import type { Command } from "./command.js";

export abstract class AddObjectCommand<TNode extends CanvasNode> implements Command {
  private node: TNode | undefined;

  get nodeId(): string | undefined {
    return this.node?.id;
  }

  do(state: EditorState): EditorState {
    this.node ??= this.createNode(state);
    return this.node === undefined ? state : addNode(state, this.node);
  }

  undo(state: EditorState): EditorState {
    return this.node === undefined ? state : removeNode(state, this.node.id);
  }

  protected abstract createNode(state: EditorState): TNode | undefined;
}

export class UpdateObjectCommand implements Command {
  private previous: ObjectNodeChanges | TextNodeChanges | undefined;

  constructor(
    private readonly id: string,
    private readonly changes: ObjectNodeChanges | TextNodeChanges,
  ) {
    this.changes = { ...changes };
  }

  do(state: EditorState): EditorState {
    const current = findNode(state, this.id);
    if (current === undefined || "text" in this.changes && this.changes.text === "") {
      return state;
    }
    const next = editNode(state, this.id, this.changes);
    if (next === state) {
      return state;
    }
    const previous: Record<string, unknown> = {
      ...(this.changes.x === undefined ? {} : { x: current.x }),
      ...(this.changes.y === undefined ? {} : { y: current.y }),
      ...("text" in this.changes && current.type === "text" ? { text: current.text } : {}),
      ...("scale" in this.changes ? { scale: current.scale } : {}),
    };
    if (current.type === "text") {
      for (const key of TEXT_NODE_STYLE_KEYS) {
        if (key in this.changes) previous[key] = current[key];
      }
    }
    this.previous ??= previous as ObjectNodeChanges | TextNodeChanges;
    return next;
  }

  undo(state: EditorState): EditorState {
    return this.previous === undefined ? state : editNode(state, this.id, this.previous);
  }
}

export class MoveObjectCommand extends UpdateObjectCommand {
  constructor(id: string, x: number, y: number) {
    super(id, { x, y });
  }
}

export class ScaleObjectCommand extends UpdateObjectCommand {
  constructor(id: string, scale: number) {
    super(id, { scale });
  }
}

export interface ObjectTransform {
  readonly id: string;
  readonly x?: number;
  readonly y?: number;
  readonly scale?: number;
}

/** Moves and/or scales several objects as one reversible history entry. */
export class TransformObjectsCommand implements Command {
  private previous: ObjectTransform[] | undefined;
  private readonly transforms: readonly ObjectTransform[];

  constructor(transforms: readonly ObjectTransform[]) {
    this.transforms = transforms.map((transform) => ({ ...transform }));
  }

  do(state: EditorState): EditorState {
    let next = state;
    const previous: ObjectTransform[] = [];
    for (const transform of this.transforms) {
      const current = findNode(next, transform.id);
      if (current === undefined) continue;
      const changes: ObjectNodeChanges = {
        ...(transform.x === undefined ? {} : { x: transform.x }),
        ...(transform.y === undefined ? {} : { y: transform.y }),
        ...(transform.scale === undefined ? {} : { scale: transform.scale }),
      };
      const updated = editNode(next, transform.id, changes);
      if (updated === next) continue;
      previous.push({
        id: transform.id,
        ...(transform.x === undefined ? {} : { x: current.x }),
        ...(transform.y === undefined ? {} : { y: current.y }),
        ...(transform.scale === undefined ? {} : { scale: current.scale }),
      });
      next = updated;
    }
    this.previous ??= previous;
    return next;
  }

  undo(state: EditorState): EditorState {
    let previousState = state;
    for (const transform of this.previous ?? []) {
      previousState = editNode(previousState, transform.id, {
        ...(transform.x === undefined ? {} : { x: transform.x }),
        ...(transform.y === undefined ? {} : { y: transform.y }),
        ...("scale" in transform ? { scale: transform.scale } : {}),
      });
    }
    return previousState;
  }
}

export class RemoveObjectCommand implements Command {
  private removed: CanvasNode | undefined;
  private removedIndex: number | undefined;

  constructor(
    private readonly id: string,
    private readonly expectedType?: CanvasNode["type"],
  ) {}

  do(state: EditorState): EditorState {
    const index = state.document.nodes.findIndex((node) => node.id === this.id);
    const current = state.document.nodes[index];
    if (index < 0 || current === undefined ||
      this.expectedType !== undefined && current.type !== this.expectedType) return state;
    if (this.removed === undefined) {
      this.removed = current.type === "stroke"
        ? { ...current, points: current.points.map((point) => ({ ...point })) }
        : { ...current };
      this.removedIndex = index;
    }
    return removeNode(state, this.id);
  }

  undo(state: EditorState): EditorState {
    return this.removed === undefined || this.removedIndex === undefined
      ? state : insertNode(state, this.removed, this.removedIndex);
  }
}
