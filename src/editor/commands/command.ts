import type { EditorState } from "../../document/model.js";

export interface Command {
  do(state: EditorState): EditorState;
  undo(state: EditorState): EditorState;
}