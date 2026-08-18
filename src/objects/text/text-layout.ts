import type { Point } from "../../canvas/geometry.js";
import {
  DEFAULT_TEXT_FONT_FAMILY,
  DEFAULT_TEXT_FONT_SIZE,
  type TextFontFamily,
  type TextNode,
} from "../../document/model.js";

export const LABEL_FONT_SIZE = DEFAULT_TEXT_FONT_SIZE;
export const LABEL_FONT = `${LABEL_FONT_SIZE}px sans-serif`;
export const TEXT_LINE_HEIGHT_RATIO = 1.2;
export const HANDWRITTEN_FONT_NAME = "Canvas Patrick Hand";

export interface TextLayoutLine {
  readonly text: string;
  readonly width: number;
  /** Baseline offset from the text node's top edge, before object scaling. */
  readonly baseline: number;
}

export interface TextLayout {
  readonly lines: readonly TextLayoutLine[];
  readonly width: number;
  readonly height: number;
  readonly ascent: number;
  readonly descent: number;
  readonly lineHeight: number;
  readonly leftBearing: number;
  readonly rightBearing: number;
}

export interface TextBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /** The first line's baseline, retained for the single-line API. */
  readonly baseline: number;
}

type TextMeasurementContext = Pick<CanvasRenderingContext2D, "measureText"> &
  Partial<Pick<CanvasRenderingContext2D, "font">>;

export function textFontFamily(node: Pick<TextNode, "fontFamily">): TextFontFamily {
  return node.fontFamily ?? DEFAULT_TEXT_FONT_FAMILY;
}

export function textFontSize(node: Pick<TextNode, "fontSize">): number {
  return node.fontSize ?? LABEL_FONT_SIZE;
}

export function textLineHeight(node: Pick<TextNode, "fontSize">): number {
  return textFontSize(node) * TEXT_LINE_HEIGHT_RATIO;
}

/** Returns the exact legacy font string for nodes that omit the new style fields. */
export function textCanvasFont(
  node: Pick<TextNode, "fontFamily" | "fontSize">,
): string {
  const size = textFontSize(node);
  return textFontFamily(node) === "handwritten"
    ? `${size}px "${HANDWRITTEN_FONT_NAME}", cursive`
    : `${size}px sans-serif`;
}

/**
 * Measures hard line breaks and optional width-constrained soft wrapping.
 * Wrapping prefers whitespace and falls back to code-point boundaries for a
 * word that is wider than maxWidth.
 */
export function layoutText(
  context: TextMeasurementContext,
  node: Pick<TextNode, "text" | "fontFamily" | "fontSize" | "maxWidth">,
): TextLayout {
  return withTextFont(context, node, () => {
    const fontSize = textFontSize(node);
    const lineHeight = textLineHeight(node);
    const textLines = normalizedHardLines(node.text).flatMap((line) =>
      node.maxWidth === undefined ? [line] : wrapLine(context, line, node.maxWidth)
    );
    const lines = textLines.length === 0 ? [""] : textLines;
    const measured = lines.map((text) => ({ text, metrics: context.measureText(text) }));
    const firstVisible = measured.find(({ text }) => text.length > 0)?.metrics ??
      context.measureText("M");
    const lastVisible = [...measured].reverse().find(({ text }) => text.length > 0)?.metrics ??
      firstVisible;
    const ascent = finiteMetric(firstVisible.actualBoundingBoxAscent, fontSize * 0.8);
    const descent = finiteMetric(lastVisible.actualBoundingBoxDescent, fontSize * 0.2);
    let leftBearing = 0;
    let rightBearing = 0;
    let width = 0;
    const layoutLines = measured.map(({ text, metrics }, index) => {
      const lineWidth = finiteMetric(metrics.width, 0);
      if (text.length > 0) {
        leftBearing = Math.max(
          leftBearing,
          finiteMetric(metrics.actualBoundingBoxLeft, 0),
        );
        rightBearing = Math.max(
          rightBearing,
          finiteMetric(metrics.actualBoundingBoxRight, lineWidth),
        );
      }
      width = Math.max(width, lineWidth);
      return { text, width: lineWidth, baseline: ascent + index * lineHeight };
    });
    return {
      lines: layoutLines,
      width,
      height: ascent + descent + (layoutLines.length - 1) * lineHeight,
      ascent,
      descent,
      lineHeight,
      leftBearing,
      rightBearing,
    };
  });
}

export function measureTextBounds(
  context: TextMeasurementContext,
  node: Pick<
    TextNode,
    "x" | "y" | "text" | "scale" | "fontFamily" | "fontSize" | "maxWidth"
  >,
): TextBounds {
  const layout = layoutText(context, node);
  const scale = node.scale ?? 1;
  return {
    left: node.x - layout.leftBearing * scale,
    top: node.y,
    right: node.x + layout.rightBearing * scale,
    bottom: node.y + layout.height * scale,
    baseline: node.y + layout.ascent * scale,
  };
}

export function hitTestLabels(
  context: TextMeasurementContext,
  nodes: readonly TextNode[],
  point: Point,
): TextNode | undefined {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node === undefined) continue;
    const bounds = measureTextBounds(context, node);
    if (
      point.x >= bounds.left &&
      point.x <= bounds.right &&
      point.y >= bounds.top &&
      point.y <= bounds.bottom
    ) {
      return node;
    }
  }
  return undefined;
}

let handwrittenFontPromise: Promise<void> | undefined;

/** Loads the bundled OFL-licensed face once and resolves after it is usable. */
export function loadHandwrittenFont(): Promise<void> {
  if (handwrittenFontPromise !== undefined) return handwrittenFontPromise;
  if (
    typeof document === "undefined" ||
    typeof FontFace === "undefined" ||
    document.fonts === undefined
  ) {
    return Promise.resolve();
  }
  const source = new URL("./assets/PatrickHand-Regular.woff2", import.meta.url);
  const face = new FontFace(
    HANDWRITTEN_FONT_NAME,
    `url("${source.href}") format("woff2")`,
    { style: "normal", weight: "400", display: "swap" },
  );
  document.fonts.add(face);
  handwrittenFontPromise = face.load().then(() => undefined);
  return handwrittenFontPromise;
}

function withTextFont<T>(
  context: TextMeasurementContext,
  node: Pick<TextNode, "fontFamily" | "fontSize">,
  measure: () => T,
): T {
  if (!("font" in context) || typeof context.font !== "string") return measure();
  const previous = context.font;
  context.font = textCanvasFont(node);
  try {
    return measure();
  } finally {
    context.font = previous;
  }
}

function normalizedHardLines(text: string): string[] {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
}

function wrapLine(
  context: Pick<CanvasRenderingContext2D, "measureText">,
  line: string,
  maxWidth: number,
): string[] {
  if (line.length === 0) return [""];
  const tokens = line.split(/(\s+)/u).filter((token) => token.length > 0);
  const result: string[] = [];
  let current = "";

  for (const token of tokens) {
    if (/^\s+$/u.test(token)) {
      if (current.length > 0) current += token;
      continue;
    }
    const candidate = current + token;
    if (current.trim().length > 0 && context.measureText(candidate).width > maxWidth) {
      result.push(current.trimEnd());
      current = "";
    }
    if (context.measureText(token).width <= maxWidth) {
      current += token;
      continue;
    }
    const chunks = splitWideToken(context, token, maxWidth);
    for (let index = 0; index < chunks.length - 1; index += 1) {
      const chunk = chunks[index];
      if (chunk !== undefined) result.push(chunk);
    }
    current = chunks.at(-1) ?? "";
  }
  if (current.length > 0 || result.length === 0) result.push(current.trimEnd());
  return result;
}

function splitWideToken(
  context: Pick<CanvasRenderingContext2D, "measureText">,
  token: string,
  maxWidth: number,
): string[] {
  const characters = Array.from(token);
  const chunks: string[] = [];
  let current = "";
  for (const character of characters) {
    if (current.length > 0 && context.measureText(current + character).width > maxWidth) {
      chunks.push(current);
      current = character;
    } else {
      current += character;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function finiteMetric(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
