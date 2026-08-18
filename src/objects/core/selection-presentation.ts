import type { Point } from "../../canvas/geometry.js";
import type { SelectionBounds } from "./canvas-object.js";

export const SELECTION_PADDING_SCREEN = 4;
export const SELECTION_BORDER_SCREEN = 1;
export const SELECTION_OUTLINE_SCREEN = 2;
export const SELECTION_BORDER_COLOR = "#2563eb";
export const SELECTION_OUTLINE_COLOR = "rgba(37, 99, 235, 0.22)";
export const SELECTION_BACKGROUND_COLOR = "#ffffff";
export const SELECTION_RESIZE_HANDLE_SIZE_SCREEN = 10;
export const SELECTION_RESIZE_HIT_SIZE_SCREEN = 16;

export interface SelectionBoxDrawOptions {
  readonly fill?: boolean;
  readonly radiusScreen?: number;
  readonly drawContent?: () => void;
}

export function isPointInSelectionBounds(
  point: Point,
  bounds: SelectionBounds,
  padding = 0,
): boolean {
  return point.x >= bounds.left - padding && point.x <= bounds.right + padding &&
    point.y >= bounds.top - padding && point.y <= bounds.bottom + padding;
}

export function hitTestSelectionHandle(
  bounds: SelectionBounds,
  point: Point,
  viewportScale: number,
): boolean {
  const hitSize = Math.max(
    SELECTION_RESIZE_HANDLE_SIZE_SCREEN,
    SELECTION_RESIZE_HIT_SIZE_SCREEN,
  ) / viewportScale;
  return Math.abs(point.x - bounds.right) <= hitSize / 2 &&
    Math.abs(point.y - bounds.bottom) <= hitSize / 2;
}

export function drawSelectionBox(
  context: CanvasRenderingContext2D,
  bounds: SelectionBounds,
  viewportScale: number,
  options: SelectionBoxDrawOptions = {},
): void {
  const width = bounds.right - bounds.left;
  const height = bounds.bottom - bounds.top;
  context.save();
  context.beginPath();
  if (options.radiusScreen === undefined) {
    context.rect(bounds.left, bounds.top, width, height);
  } else {
    context.roundRect(
      bounds.left,
      bounds.top,
      width,
      height,
      options.radiusScreen / viewportScale,
    );
  }
  if (options.fill === true) {
    context.fillStyle = SELECTION_BACKGROUND_COLOR;
    context.fill();
  }
  context.strokeStyle = SELECTION_OUTLINE_COLOR;
  context.lineWidth = SELECTION_OUTLINE_SCREEN * 2 / viewportScale;
  context.stroke();
  context.strokeStyle = SELECTION_BORDER_COLOR;
  context.lineWidth = SELECTION_BORDER_SCREEN / viewportScale;
  context.stroke();
  options.drawContent?.();

  const handleSize = SELECTION_RESIZE_HANDLE_SIZE_SCREEN / viewportScale;
  context.fillStyle = SELECTION_BACKGROUND_COLOR;
  context.fillRect(
    bounds.right - handleSize / 2,
    bounds.bottom - handleSize / 2,
    handleSize,
    handleSize,
  );
  context.strokeStyle = SELECTION_BORDER_COLOR;
  context.lineWidth = SELECTION_BORDER_SCREEN / viewportScale;
  context.strokeRect(
    bounds.right - handleSize / 2,
    bounds.bottom - handleSize / 2,
    handleSize,
    handleSize,
  );
  context.restore();
}

export function drawSelectionMarquee(
  context: CanvasRenderingContext2D,
  bounds: SelectionBounds,
  viewportScale: number,
): void {
  context.save();
  context.fillStyle = "rgba(37, 99, 235, 0.08)";
  context.fillRect(
    bounds.left,
    bounds.top,
    bounds.right - bounds.left,
    bounds.bottom - bounds.top,
  );
  context.strokeStyle = SELECTION_BORDER_COLOR;
  context.lineWidth = 1 / viewportScale;
  context.setLineDash([5 / viewportScale, 4 / viewportScale]);
  context.strokeRect(
    bounds.left,
    bounds.top,
    bounds.right - bounds.left,
    bounds.bottom - bounds.top,
  );
  context.restore();
}