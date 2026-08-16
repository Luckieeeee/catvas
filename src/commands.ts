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
} from "./model.js";

export interface Command {
  do(state: EditorState): EditorState;
  undo(state: EditorState): EditorState;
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
      };
    }
    return addTextNode(state, this.node);
  }

  undo(state: EditorState): EditorState {
    return this.node === undefined ? state : removeTextNode(state, this.node.id);
  }
}

export class EditTextCommand implements Command {
  private readonly id: string;
  private readonly changes: TextNodeChanges;
  private previous: TextNode | undefined;

  constructor(id: string, changes: TextNodeChanges) {
    this.id = id;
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
      this.previous = { ...current };
    }
    return next;
  }

  undo(state: EditorState): EditorState {
    if (this.previous === undefined) {
      return state;
    }
    return editTextNode(state, this.id, {
      x: this.previous.x,
      y: this.previous.y,
      text: this.previous.text,
    });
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
