import {
  MAX_OBJECT_SCALE,
  MIN_OBJECT_SCALE,
  type CanvasNodeBase,
  type CanvasNodeDefinition,
  type ObjectNodeChanges,
  fail,
  validateFiniteNumber,
} from "./canvas-node.js";

export type TextFontFamily = "sans" | "handwritten";

export const DEFAULT_TEXT_FONT_FAMILY: TextFontFamily = "sans";
export const DEFAULT_TEXT_FONT_SIZE = 64;
export const TEXT_NODE_STYLE_KEYS = ["fontFamily", "fontSize", "maxWidth"] as const;

export interface TextNodeStyle {
  /** Defaults to the legacy sans-serif face when omitted. */
  readonly fontFamily?: TextFontFamily;
  /** Defaults to the legacy 64 px size when omitted. */
  readonly fontSize?: number;
  /** Wraps text to this width in unscaled page units when present. */
  readonly maxWidth?: number;
}

export interface TextNode extends CanvasNodeBase, TextNodeStyle {
  readonly type: "text";
  readonly text: string;
}

export interface NewTextNode extends TextNodeStyle {
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly scale?: number;
}

export type TextNodeChanges = ObjectNodeChanges & {
  readonly text?: string;
  readonly fontFamily?: TextFontFamily | undefined;
  readonly fontSize?: number | undefined;
  readonly maxWidth?: number | undefined;
};

export function definedTextNodeStyle(style: TextNodeStyle): TextNodeStyle {
  const defined: Record<string, TextFontFamily | number> = {};
  for (const key of TEXT_NODE_STYLE_KEYS) {
    const value = style[key];
    if (value !== undefined) defined[key] = value;
  }
  return defined;
}

/** Backward-compatible names retained for consumers of the text-only API. */
export const MIN_TEXT_SCALE = MIN_OBJECT_SCALE;
export const MAX_TEXT_SCALE = MAX_OBJECT_SCALE;

export const textNodeDefinition: CanvasNodeDefinition<TextNode> = {
  type: "text",
  validate(node, path) {
    if (typeof node.text !== "string" || node.text.length === 0) {
      fail(`${path}.text`, "must be a non-empty string");
    }
    if (
      node.fontFamily !== undefined &&
      node.fontFamily !== "sans" &&
      node.fontFamily !== "handwritten"
    ) {
      fail(`${path}.fontFamily`, 'must be either "sans" or "handwritten"');
    }
    validatePositiveOptional(node.fontSize, `${path}.fontSize`);
    validatePositiveOptional(node.maxWidth, `${path}.maxWidth`);
  },
  copy: (node) => ({ ...node }),
  equals: (left, right) =>
    left.text === right.text &&
    (left.fontFamily ?? DEFAULT_TEXT_FONT_FAMILY) ===
      (right.fontFamily ?? DEFAULT_TEXT_FONT_FAMILY) &&
    (left.fontSize ?? DEFAULT_TEXT_FONT_SIZE) ===
      (right.fontSize ?? DEFAULT_TEXT_FONT_SIZE) &&
    left.maxWidth === right.maxWidth,
  isEmpty: (node) => node.text.length === 0,
};

function validatePositiveOptional(value: unknown, path: string): void {
  if (value === undefined) return;
  validateFiniteNumber(value, path);
  if (value <= 0) fail(path, "must be greater than 0");
}
