import type { TextNode } from "../../document/model.js";
import type { CanvasToolType } from "../core/canvas-tool.js";

export const textTool: CanvasToolType<TextNode> = {
  type: "text",
  cursor: "text",

  create(controller, point) {
    controller.beginCreate(point.x, point.y);
  },

  edit(controller, node) {
    controller.beginEdit(node.id);
  },
};