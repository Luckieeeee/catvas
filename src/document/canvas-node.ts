export type CanvasNodeType = "text" | "stroke";

export interface CanvasNodeBase {
  readonly id: string;
  readonly type: CanvasNodeType;
  readonly x: number;
  readonly y: number;
  /** Uniform object scale. Omitted values are treated as 1. */
  readonly scale?: number;
}

export interface CanvasNodeDefinition<TNode extends CanvasNodeBase> {
  readonly type: TNode["type"];
  validate(node: Record<string, unknown>, path: string): void;
  copy(node: TNode): TNode;
  equals(left: TNode, right: TNode): boolean;
  isEmpty(node: TNode): boolean;
}

export type ObjectNodeChanges = Partial<Pick<CanvasNodeBase, "x" | "y">> & {
  /** `undefined` removes a stored scale and restores the default value of 1. */
  readonly scale?: number | undefined;
};

export const MIN_OBJECT_SCALE = 0.25;
export const MAX_OBJECT_SCALE = 8;

export class DocumentValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "DocumentValidationError";
    this.path = path;
  }
}

export function validateScale(scale: unknown, path: string): void {
  if (scale === undefined) return;
  validateFiniteNumber(scale, `${path}.scale`, MIN_OBJECT_SCALE, MAX_OBJECT_SCALE);
}

export function validateCoordinate(
  value: unknown,
  name: string,
  maximum: number,
  path: string,
): void {
  validateFiniteNumber(value, `${path}.${name}`, 0, maximum);
}

export function validateFiniteNumber(
  value: unknown,
  path: string,
  minimum?: number,
  maximum?: number,
): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(path, "must be a finite number");
  }
  if (minimum !== undefined && maximum !== undefined && (value < minimum || value > maximum)) {
    fail(path, `must be between ${minimum} and ${maximum}`);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function fail(path: string, message: string): never {
  throw new DocumentValidationError(path, message);
}