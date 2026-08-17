import {
  MAX_OBJECT_SCALE,
  MIN_OBJECT_SCALE,
  type CanvasNodeBase,
  type CanvasNodeDefinition,
  type ObjectNodeChanges,
  fail,
} from "./canvas-node.js";

export interface TextNode extends CanvasNodeBase {
  readonly type: "text";
  readonly text: string;
}

export interface NewTextNode {
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly scale?: number;
}

export type TextNodeChanges = ObjectNodeChanges & Partial<Pick<TextNode, "text">>;

/** Backward-compatible names retained for consumers of the text-only API. */
export const MIN_TEXT_SCALE = MIN_OBJECT_SCALE;
export const MAX_TEXT_SCALE = MAX_OBJECT_SCALE;

export const textNodeDefinition: CanvasNodeDefinition<TextNode> = {
  type: "text",
  validate(node, path) {
    if (typeof node.text !== "string" || node.text.length === 0) {
      fail(`${path}.text`, "must be a non-empty string");
    }
  },
  copy: (node) => ({ ...node }),
  equals: (left, right) => left.text === right.text,
  isEmpty: (node) => node.text.length === 0,
};