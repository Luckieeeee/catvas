import {
  type EditorState,
  type NewTextNode,
  type TextNode,
  type TextNodeChanges,
  definedTextNodeStyle,
  generateTextNodeId,
} from "../../document/model.js";
import {
  AddObjectCommand,
  MoveObjectCommand,
  RemoveObjectCommand,
  ScaleObjectCommand,
  UpdateObjectCommand,
} from "./object-commands.js";

export class AddTextCommand extends AddObjectCommand<TextNode> {
  private readonly input: NewTextNode;

  constructor(input: NewTextNode) {
    super();
    this.input = { ...input };
  }

  protected createNode(state: EditorState): TextNode | undefined {
    if (this.input.text.length === 0) return undefined;
    return {
      id: this.input.id ?? generateTextNodeId(state.document),
      type: "text",
      x: this.input.x,
      y: this.input.y,
      text: this.input.text,
      ...definedTextNodeStyle(this.input),
      ...(this.input.scale === undefined || this.input.scale === 1
        ? {} : { scale: this.input.scale }),
    };
  }
}

export class EditTextCommand extends UpdateObjectCommand {
  constructor(id: string, changes: TextNodeChanges) {
    super(id, changes);
  }
}

export { MoveObjectCommand as MoveTextCommand };
export { ScaleObjectCommand as ScaleTextCommand };

export class RemoveTextCommand extends RemoveObjectCommand {
  constructor(id: string) {
    super(id, "text");
  }
}
