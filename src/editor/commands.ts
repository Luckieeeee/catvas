import {
  type EditorState,
  type NewTextNode,
  type TextNode,
  type TextNodeChanges,
  addTextNode,
  editTextNode,
  findTextNode,
  generateTextNodeId,
  insertTextNode,
  removeTextNode,
} from "../document/model.js";

export interface Command {
  do(state: EditorState): EditorState;
  undo(state: EditorState): EditorState;
}

class UpdateTextCommand implements Command {
  private previous: TextNodeChanges | undefined;

  constructor(
    private readonly id: string,
    private readonly changes: TextNodeChanges,
  ) {
    this.changes = { ...changes };
  }

  do(state: EditorState): EditorState {
    const current = findTextNode(state, this.id);
    if (current === undefined || this.changes.text === "") {
      return state;
    }
    const next = editTextNode(state, this.id, this.changes);
    if (next === state) {
      return state;
    }
    if (this.previous === undefined) {
      this.previous = {
        ...(this.changes.x === undefined ? {} : { x: current.x }),
        ...(this.changes.y === undefined ? {} : { y: current.y }),
        ...(this.changes.text === undefined ? {} : { text: current.text }),
        ...("scale" in this.changes ? { scale: current.scale } : {}),
      };
    }
    return next;
  }

  undo(state: EditorState): EditorState {
    return this.previous === undefined
      ? state
      : editTextNode(state, this.id, this.previous);
  }
}

export class AddTextCommand implements Command {
  private readonly input: NewTextNode;
  private node: TextNode | undefined;

  constructor(input: NewTextNode) {
    this.input = { ...input };
  }

  get nodeId(): string | undefined {
    return this.node?.id;
  }

  do(state: EditorState): EditorState {
    if (this.input.text.length === 0) {
      return state;
    }
    if (this.node === undefined) {
      this.node = {
        id: this.input.id ?? generateTextNodeId(state.document),
        type: "text",
        x: this.input.x,
        y: this.input.y,
        text: this.input.text,
        ...(this.input.scale === undefined || this.input.scale === 1
          ? {}
          : { scale: this.input.scale }),
      };
    }
    return addTextNode(state, this.node);
  }

  undo(state: EditorState): EditorState {
    return this.node === undefined ? state : removeTextNode(state, this.node.id);
  }
}

export class EditTextCommand extends UpdateTextCommand {
  constructor(id: string, changes: TextNodeChanges) {
    super(id, changes);
  }
}

/** Moves one text node while leaving its content unchanged. */
export class MoveTextCommand extends UpdateTextCommand {
  constructor(id: string, x: number, y: number) {
    super(id, { x, y });
  }
}

/** Uniformly scales one text node while leaving its anchor and content unchanged. */
export class ScaleTextCommand extends UpdateTextCommand {
  constructor(id: string, scale: number) {
    super(id, { scale });
  }
}

export class RemoveTextCommand implements Command {
  private readonly id: string;
  private removed: TextNode | undefined;
  private removedIndex: number | undefined;

  constructor(id: string) {
    this.id = id;
  }

  do(state: EditorState): EditorState {
    const index = state.document.nodes.findIndex((node) => node.id === this.id);
    const current = state.document.nodes[index];
    if (index < 0 || current === undefined) {
      return state;
    }
    if (this.removed === undefined) {
      this.removed = { ...current };
      this.removedIndex = index;
    }
    return removeTextNode(state, this.id);
  }

  undo(state: EditorState): EditorState {
    if (this.removed === undefined || this.removedIndex === undefined) {
      return state;
    }
    return insertTextNode(state, this.removed, this.removedIndex);
  }
}
