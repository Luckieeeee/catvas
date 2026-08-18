import type { Point } from "../../canvas/geometry.js";
import type { TextNode } from "../../document/model.js";

export const LABEL_FONT_SIZE = 64;
export const LABEL_FONT = `${LABEL_FONT_SIZE}px sans-serif`;

export interface TextBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly baseline: number;
}

export function measureTextBounds(
  context: Pick<CanvasRenderingContext2D, "measureText">,
  node: Pick<TextNode, "x" | "y" | "text" | "scale">,
): TextBounds {
  const metrics = context.measureText(node.text);
  const scale = node.scale ?? 1;
  const ascent = finiteMetric(metrics.actualBoundingBoxAscent, LABEL_FONT_SIZE * 0.8);
  const descent = finiteMetric(metrics.actualBoundingBoxDescent, LABEL_FONT_SIZE * 0.2);
  const leftBearing = finiteMetric(metrics.actualBoundingBoxLeft, 0);
  const rightBearing = finiteMetric(metrics.actualBoundingBoxRight, metrics.width);
  return {
    left: node.x - leftBearing * scale,
    top: node.y,
    right: node.x + rightBearing * scale,
    bottom: node.y + (ascent + descent) * scale,
    baseline: node.y + ascent * scale,
  };
}

export function hitTestLabels(
  context: Pick<CanvasRenderingContext2D, "measureText">,
  nodes: readonly TextNode[],
  point: Point,
): TextNode | undefined {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node === undefined) {
      continue;
    }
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

function finiteMetric(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
