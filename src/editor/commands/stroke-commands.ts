import {
  DEFAULT_STROKE_COLOR,
  DEFAULT_STROKE_WIDTH,
  type EditorState,
  type NewStrokeNode,
  type StrokeNode,
  generateStrokeNodeId,
} from "../../document/model.js";
import { AddObjectCommand, RemoveObjectCommand } from "./object-commands.js";

export class AddStrokeCommand extends AddObjectCommand<StrokeNode> {
  private readonly input: NewStrokeNode;

  constructor(input: NewStrokeNode) {
    super();
    this.input = { ...input, points: input.points.map((point) => ({ ...point })) };
  }

  protected createNode(state: EditorState): StrokeNode | undefined {
    if (this.input.points.length === 0) return undefined;
    return {
      id: this.input.id ?? generateStrokeNodeId(state.document),
      type: "stroke",
      x: this.input.x,
      y: this.input.y,
      points: this.input.points.map((point) => ({ ...point })),
      width: this.input.width ?? DEFAULT_STROKE_WIDTH,
      color: this.input.color ?? DEFAULT_STROKE_COLOR,
      ...(this.input.scale === undefined || this.input.scale === 1
        ? {} : { scale: this.input.scale }),
    };
  }
}

export class RemoveStrokeCommand extends RemoveObjectCommand {
  constructor(id: string) {
    super(id, "stroke");
  }
}