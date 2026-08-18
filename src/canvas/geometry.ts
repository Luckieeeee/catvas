/** A point in either page (world) or viewport (screen) coordinates. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Geometry needed to project a fixed-size page into a viewport. */
export interface CanvasTransform {
  /** Screen pixels per world unit. */
  readonly scale: number;
  /** Screen-space x coordinate of the page origin. */
  readonly offsetX: number;
  /** Screen-space y coordinate of the page origin. */
  readonly offsetY: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
}

/** Backwards-compatible name for the transform initially returned by fit. */
export type CanvasFitTransform = CanvasTransform;

/** The world-coordinate rectangle currently visible through the viewport. */
export interface WorldBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

type NumberRule = "finite" | "positive";

const DIMENSION_RULES = {
  viewportWidth: "positive",
  viewportHeight: "positive",
  pageWidth: "positive",
  pageHeight: "positive",
} as const satisfies Record<string, NumberRule>;

const POINT_RULES = {
  x: "finite",
  y: "finite",
} as const satisfies Record<string, NumberRule>;

const TRANSFORM_RULES = {
  ...DIMENSION_RULES,
  scale: "positive",
  offsetX: "finite",
  offsetY: "finite",
} as const satisfies Record<string, NumberRule>;

/** Creates the largest uniform transform that shows and centers the full page. */
export function computeFitTransform(
  viewportWidth: number,
  viewportHeight: number,
  pageWidth: number,
  pageHeight: number,
): CanvasTransform {
  validate({ viewportWidth, viewportHeight, pageWidth, pageHeight }, "dimensions", DIMENSION_RULES, false);
  const scale = Math.min(viewportWidth / pageWidth, viewportHeight / pageHeight);
  return {
    scale,
    offsetX: (viewportWidth - pageWidth * scale) / 2,
    offsetY: (viewportHeight - pageHeight * scale) / 2,
    viewportWidth,
    viewportHeight,
    pageWidth,
    pageHeight,
  };
}

/** Projects a page-coordinate point into viewport coordinates. */
export function worldToScreen(point: Point, transform: CanvasTransform): Point {
  validate(point, "point", POINT_RULES);
  validate(transform, "transform", TRANSFORM_RULES, false);
  return {
    x: transform.offsetX + point.x * transform.scale,
    y: transform.offsetY + point.y * transform.scale,
  };
}

/** Projects a viewport-coordinate point into page coordinates. */
export function screenToWorld(point: Point, transform: CanvasTransform): Point {
  validate(point, "point", POINT_RULES);
  validate(transform, "transform", TRANSFORM_RULES, false);
  return {
    x: (point.x - transform.offsetX) / transform.scale,
    y: (point.y - transform.offsetY) / transform.scale,
  };
}

export function isPointOnPage(point: Point, transform: CanvasTransform): boolean {
  validate(point, "point", POINT_RULES);
  validate(transform, "transform", TRANSFORM_RULES, false);
  return (
    point.x >= 0 &&
    point.y >= 0 &&
    point.x <= transform.pageWidth &&
    point.y <= transform.pageHeight
  );
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/** Returns the viewport rectangle in world coordinates. */
export function getVisibleWorldBounds(transform: CanvasTransform): WorldBounds {
  validate(transform, "transform", TRANSFORM_RULES, false);
  const topLeft = screenToWorld({ x: 0, y: 0 }, transform);
  const bottomRight = screenToWorld(
    { x: transform.viewportWidth, y: transform.viewportHeight },
    transform,
  );
  return {
    left: topLeft.x,
    top: topLeft.y,
    right: bottomRight.x,
    bottom: bottomRight.y,
    width: bottomRight.x - topLeft.x,
    height: bottomRight.y - topLeft.y,
  };
}

/**
 * Moves the viewport camera through the page by a world-coordinate delta.
 * Positive x moves the camera right; positive y moves it down.
 */
export function panViewport(
  transform: CanvasTransform,
  deltaX: number,
  deltaY: number,
): CanvasTransform {
  validate(transform, "transform", TRANSFORM_RULES, false);
  validate(deltaX, "deltaX", "finite");
  validate(deltaY, "deltaY", "finite");
  return {
    ...transform,
    offsetX: transform.offsetX - deltaX * transform.scale,
    offsetY: transform.offsetY - deltaY * transform.scale,
  };
}

/**
 * Changes zoom while keeping the world point below `anchor` at the same screen
 * position. A factor above 1 zooms in and a factor below 1 zooms out.
 */
export function zoomViewport(
  transform: CanvasTransform,
  factor: number,
  anchor: Point = viewportCenter(transform),
): CanvasTransform {
  validate(transform, "transform", TRANSFORM_RULES, false);
  validate(factor, "factor", "positive");
  validate(anchor, "anchor", POINT_RULES);

  const scale = transform.scale * factor;
  validate(scale, "resulting scale", "positive");
  const worldAnchor = screenToWorld(anchor, transform);
  return {
    ...transform,
    scale,
    offsetX: anchor.x - worldAnchor.x * scale,
    offsetY: anchor.y - worldAnchor.y * scale,
  };
}

/**
 * Changes viewport dimensions while keeping its world-coordinate center fixed.
 * Page dimensions and zoom are left unchanged.
 */
export function resizeViewport(
  transform: CanvasTransform,
  viewportWidth: number,
  viewportHeight: number,
): CanvasTransform {
  validate(transform, "transform", TRANSFORM_RULES, false);
  validate(
    {
      viewportWidth,
      viewportHeight,
      pageWidth: transform.pageWidth,
      pageHeight: transform.pageHeight,
    },
    "dimensions",
    DIMENSION_RULES,
    false,
  );
  const previousCenter = screenToWorld(viewportCenter(transform), transform);
  return {
    ...transform,
    viewportWidth,
    viewportHeight,
    offsetX: viewportWidth / 2 - previousCenter.x * transform.scale,
    offsetY: viewportHeight / 2 - previousCenter.y * transform.scale,
  };
}

/**
 * Prevents navigation beyond page edges. When a scaled page is smaller than
 * the viewport on an axis, it is centered on that axis instead.
 */
export function constrainViewportToPage(transform: CanvasTransform): CanvasTransform {
  validate(transform, "transform", TRANSFORM_RULES, false);
  return {
    ...transform,
    offsetX: constrainAxis(
      transform.offsetX,
      transform.pageWidth * transform.scale,
      transform.viewportWidth,
    ),
    offsetY: constrainAxis(
      transform.offsetY,
      transform.pageHeight * transform.scale,
      transform.viewportHeight,
    ),
  };
}

function viewportCenter(transform: CanvasTransform): Point {
  return { x: transform.viewportWidth / 2, y: transform.viewportHeight / 2 };
}

function constrainAxis(offset: number, contentSize: number, viewportSize: number): number {
  if (contentSize <= viewportSize) {
    return (viewportSize - contentSize) / 2;
  }
  return Math.min(0, Math.max(viewportSize - contentSize, offset));
}

function validate(
  value: unknown,
  name: string,
  rule: NumberRule | Record<string, NumberRule>,
  qualifyFields = true,
): void {
  if (typeof rule === "object") {
    if (typeof value !== "object" || value === null) {
      throw new TypeError(`${name} must be an object`);
    }
    const fields = value as Record<string, unknown>;
    for (const [field, fieldRule] of Object.entries(rule)) {
      validate(fields[field], qualifyFields ? `${name}.${field}` : field, fieldRule);
    }
    return;
  }

  if (!Number.isFinite(value) || (rule === "positive" && (value as number) <= 0)) {
    const requirement = rule === "positive" ? "a positive finite number" : "a finite number";
    throw new RangeError(`${name} must be ${requirement}`);
  }
}
