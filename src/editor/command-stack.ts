import type { Command } from "./commands/command.js";
import {
  type EditorState,
  editorStatesEqual,
  validateDocument,
} from "../document/model.js";

export class CommandStack {
  private currentState: EditorState;
  private readonly undoHistory: Command[] = [];
  private readonly redoHistory: Command[] = [];

  constructor(initialState: EditorState) {
    validateDocument(initialState.document);
    this.currentState = initialState;
  }

  get state(): EditorState {
    return this.currentState;
  }

  execute(command: Command): EditorState {
    const next = command.do(this.currentState);
    validateDocument(next.document);
    if (editorStatesEqual(this.currentState, next)) {
      return this.currentState;
    }
    this.currentState = next;
    this.undoHistory.push(command);
    this.redoHistory.length = 0;
    return this.currentState;
  }

  undo(): EditorState {
    const command = this.undoHistory.pop();
    if (command === undefined) {
      return this.currentState;
    }
    const previous = command.undo(this.currentState);
    validateDocument(previous.document);
    this.currentState = previous;
    this.redoHistory.push(command);
    return this.currentState;
  }

  redo(): EditorState {
    const command = this.redoHistory.pop();
    if (command === undefined) {
      return this.currentState;
    }
    const next = command.do(this.currentState);
    validateDocument(next.document);
    this.currentState = next;
    this.undoHistory.push(command);
    return this.currentState;
  }

  canUndo(): boolean {
    return this.undoHistory.length > 0;
  }

  canRedo(): boolean {
    return this.redoHistory.length > 0;
  }

  clear(): void {
    this.undoHistory.length = 0;
    this.redoHistory.length = 0;
  }
}
