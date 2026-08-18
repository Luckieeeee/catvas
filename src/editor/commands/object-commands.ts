import {
  type CanvasNode,
  type EditorState,
  type ObjectNodeChanges,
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
    this.previous ??= {
      ...(this.changes.x === undefined ? {} : { x: current.x }),
      ...(this.changes.y === undefined ? {} : { y: current.y }),
      ...("text" in this.changes && current.type === "text" ? { text: current.text } : {}),
      ...("scale" in this.changes ? { scale: current.scale } : {}),
    };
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