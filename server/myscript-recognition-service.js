import { createHmac } from "node:crypto";

import { AgentSessionError } from "./agent-session-service.js";

export const MYSCRIPT_PROVIDER = "myscript-iink-rest";
export const MYSCRIPT_FORMAT = "markdown-latex";
export const MAX_RECOGNITION_STROKES = 256;
export const MAX_RECOGNITION_POINTS = 20_000;

const DEFAULT_API_URL = "https://cloud.myscript.com/api/v4.0/iink/recognize/";
const DEFAULT_LANGUAGE = "en_US";
const DEFAULT_INPUT_DPI = 96;
const DEFAULT_TIMEOUT_MS = 2_500;
const MAX_RECOGNIZED_TEXT_LENGTH = 16_000;
const MAX_UPSTREAM_BYTES = 1_000_000;

export class MyScriptRecognitionService {
  constructor({
    applicationKey,
    hmacKey,
    apiUrl = DEFAULT_API_URL,
    language = DEFAULT_LANGUAGE,
    inputDpi = DEFAULT_INPUT_DPI,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    warn = (message, details) => console.warn(message, details),
  } = {}) {
    this.applicationKey = normalizeOptionalSecret(applicationKey);
    this.hmacKey = normalizeOptionalSecret(hmacKey);
    this.apiUrl = validateApiUrl(apiUrl);
    this.language = validateLanguage(language);
    this.inputDpi = validateNumber(inputDpi, "MYSCRIPT_INPUT_DPI", 48, 600);
    this.timeoutMs = validateNumber(timeoutMs, "MYSCRIPT_TIMEOUT_MS", 100, 30_000);
    this.fetchImpl = fetchImpl;
    this.warn = warn;
  }

  get configured() {
    return this.applicationKey !== undefined && this.hmacKey !== undefined;
  }

  async recognize(input, { signal } = {}) {
    if (!this.configured) {
      throw recognitionError(503, "recognition_unavailable", "Handwriting recognition is not configured");
    }
    const prepared = prepareRecognitionInput(input, {
      inputDpi: this.inputDpi,
      language: this.language,
    });
    const body = JSON.stringify(prepared.request);
    const hmac = computeMyScriptHmac(this.applicationKey, this.hmacKey, body);
    const startedAt = Date.now();
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abortFromCaller, { once: true });
    if (signal?.aborted) abortFromCaller();
    const timeout = setTimeout(() => controller.abort(new Error("recognition_timeout")), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.apiUrl, {
        method: "POST",
        headers: {
          Accept: "application/vnd.myscript.jiix,application/json",
          "Content-Type": "application/json",
          applicationKey: this.applicationKey,
          hmac,
        },
        body,
        signal: controller.signal,
      });
      if (!response.ok) {
        this.logFailure("upstream_status", prepared, startedAt, response.status);
        throw recognitionError(503, "recognition_upstream_failed", "Handwriting recognition is unavailable");
      }
      const responseText = await readBoundedResponse(response, MAX_UPSTREAM_BYTES);
      let jiix;
      try {
        jiix = JSON.parse(responseText);
      } catch {
        this.logFailure("invalid_json", prepared, startedAt, response.status);
        throw recognitionError(503, "recognition_invalid_response", "Handwriting recognition returned an invalid response");
      }
      const result = parseMyScriptJiix(jiix, {
        strokeCount: prepared.strokeCount,
        origin: prepared.origin,
        scale: prepared.scale,
      });
      return result.status === "accepted"
        ? result
        : { status: "fallback", reason: result.reason };
    } catch (error) {
      if (error instanceof AgentSessionError) throw error;
      const callerAborted = signal?.aborted === true;
      this.logFailure(callerAborted ? "caller_aborted" : "network_or_timeout", prepared, startedAt);
      throw recognitionError(
        callerAborted ? 499 : 503,
        callerAborted ? "recognition_aborted" : "recognition_unavailable",
        callerAborted ? "Handwriting recognition was aborted" : "Handwriting recognition is unavailable",
      );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  logFailure(category, prepared, startedAt, status) {
    this.warn("MyScript recognition failed", {
      category,
      ...(status === undefined ? {} : { status }),
      durationMs: Date.now() - startedAt,
      strokes: prepared.strokeCount,
      points: prepared.pointCount,
    });
  }
}

export function prepareRecognitionInput(input, {
  inputDpi = DEFAULT_INPUT_DPI,
  language = DEFAULT_LANGUAGE,
} = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw recognitionError(400, "invalid_recognition", "Recognition input must be an object");
  }
  if (!Array.isArray(input.strokes) || input.strokes.length === 0) {
    throw recognitionError(400, "invalid_recognition", "Recognition input must contain strokes");
  }
  if (input.strokes.length > MAX_RECOGNITION_STROKES) {
    throw recognitionError(413, "recognition_too_large", `Recognition accepts at most ${MAX_RECOGNITION_STROKES} strokes`);
  }
  const dpi = validateNumber(inputDpi, "inputDpi", 48, 600);
  const recognitionLanguage = validateLanguage(language);
  const normalized = [];
  const ids = new Set();
  let pointCount = 0;
  let minimumX = Number.POSITIVE_INFINITY;
  let minimumY = Number.POSITIVE_INFINITY;
  for (let strokeIndex = 0; strokeIndex < input.strokes.length; strokeIndex += 1) {
    const stroke = input.strokes[strokeIndex];
    if (stroke === null || typeof stroke !== "object" || Array.isArray(stroke)) {
      throw recognitionError(400, "invalid_recognition", `strokes[${strokeIndex}] must be an object`);
    }
    const id = validateId(stroke.id, strokeIndex);
    if (ids.has(id)) {
      throw recognitionError(400, "invalid_recognition", `Duplicate stroke id ${JSON.stringify(id)}`);
    }
    ids.add(id);
    if (!Array.isArray(stroke.points) || stroke.points.length === 0) {
      throw recognitionError(400, "invalid_recognition", `strokes[${strokeIndex}].points must be non-empty`);
    }
    pointCount += stroke.points.length;
    if (pointCount > MAX_RECOGNITION_POINTS) {
      throw recognitionError(413, "recognition_too_large", `Recognition accepts at most ${MAX_RECOGNITION_POINTS} points`);
    }
    const points = stroke.points.map((point, pointIndex) => {
      if (point === null || typeof point !== "object" || Array.isArray(point)) {
        throw recognitionError(400, "invalid_recognition", `strokes[${strokeIndex}].points[${pointIndex}] must be an object`);
      }
      const x = validateCoordinate(point.x, `strokes[${strokeIndex}].points[${pointIndex}].x`);
      const y = validateCoordinate(point.y, `strokes[${strokeIndex}].points[${pointIndex}].y`);
      minimumX = Math.min(minimumX, x);
      minimumY = Math.min(minimumY, y);
      const pressure = typeof point.pressure === "number" && Number.isFinite(point.pressure)
        && point.pressure > 0 && point.pressure < 1
        ? point.pressure
        : undefined;
      return { x, y, pressure };
    });
    normalized.push({ id, points });
  }

  const scale = 25.4 / dpi;
  const strokes = normalized.map((stroke) => {
    const converted = {
      id: stroke.id,
      x: stroke.points.map((point) => point.x - minimumX),
      y: stroke.points.map((point) => point.y - minimumY),
    };
    if (stroke.points.every((point) => point.pressure !== undefined)) {
      converted.p = stroke.points.map((point) => point.pressure);
    }
    return converted;
  });
  return {
    origin: { x: minimumX, y: minimumY },
    scale,
    strokeCount: strokes.length,
    pointCount,
    request: {
      scaleX: scale,
      scaleY: scale,
      contentType: "Raw Content",
      configuration: {
        lang: recognitionLanguage,
        export: {
          jiix: {
            "bounding-box": true,
            ranges: true,
            strokes: false,
            glyphs: false,
            primitives: false,
          },
        },
        "raw-content": {
          configuration: {
            analyzer: { bundle: "raw-content2" },
            math: { bundle: "math2" },
          },
          classification: { types: ["text", "math", "shape", "decoration", "drawing"] },
          recognition: { types: ["text", "math"] },
        },
      },
      strokes,
    },
  };
}

export function parseMyScriptJiix(jiix, { strokeCount, origin, scale }) {
  if (
    jiix === null || typeof jiix !== "object" || Array.isArray(jiix)
    || jiix.type !== "Raw Content" || !Array.isArray(jiix.elements)
    || !Number.isSafeInteger(strokeCount) || strokeCount < 1
    || !isFinitePoint(origin) || typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0
  ) {
    return { status: "fallback", reason: "malformed_response" };
  }
  if (jiix.elements.length === 0) return { status: "fallback", reason: "empty_result" };

  const covered = new Set();
  const blocks = [];
  const textParts = [];
  for (const element of jiix.elements) {
    if (element === null || typeof element !== "object" || Array.isArray(element)) {
      return { status: "fallback", reason: "malformed_response" };
    }
    const type = normalizeBlockType(element.type);
    if (type === undefined) return { status: "fallback", reason: "unsupported_ink" };
    const ranges = parseRanges(element.range, strokeCount);
    const bounds = parseBounds(element["bounding-box"], origin, scale);
    const label = typeof element.label === "string" ? normalizeLabel(element.label) : "";
    if (ranges === undefined || bounds === undefined || label.length === 0) {
      return { status: "fallback", reason: "malformed_response" };
    }
    for (const range of ranges) {
      for (let index = range.from; index <= range.to; index += 1) covered.add(index);
    }
    blocks.push({ type, label: stripMathDelimiters(label, type), bounds, strokeRanges: ranges });
    textParts.push(type === "math" ? asDelimitedMath(label) : label);
  }
  if (covered.size !== strokeCount) return { status: "fallback", reason: "incomplete_coverage" };
  const text = textParts.join("\n").trim();
  if (text.length === 0 || text.length > MAX_RECOGNIZED_TEXT_LENGTH) {
    return { status: "fallback", reason: text.length === 0 ? "empty_result" : "result_too_large" };
  }
  return {
    status: "accepted",
    provider: MYSCRIPT_PROVIDER,
    format: MYSCRIPT_FORMAT,
    text,
    blocks,
  };
}

export function computeMyScriptHmac(applicationKey, hmacKey, body) {
  return createHmac("sha512", `${applicationKey}${hmacKey}`).update(body, "utf8").digest("hex");
}

function parseRanges(value, strokeCount) {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const ranges = [];
  for (const interval of value) {
    const from = interval?.from?.stroke;
    const to = interval?.to?.stroke;
    if (
      !Number.isSafeInteger(from) || !Number.isSafeInteger(to)
      || from < 0 || to < from || to >= strokeCount
    ) return undefined;
    ranges.push({ from, to });
  }
  return ranges;
}

function parseBounds(value, origin, scale) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const x = value.x;
  const y = value.y;
  const width = value.width;
  const height = value.height;
  if (![x, y, width, height].every((number) => typeof number === "number" && Number.isFinite(number)) || width < 0 || height < 0) {
    return undefined;
  }
  return {
    x: origin.x + x / scale,
    y: origin.y + y / scale,
    width: width / scale,
    height: height / scale,
  };
}

function normalizeBlockType(value) {
  if (value === "Text") return "text";
  if (value === "Math") return "math";
  return undefined;
}

function normalizeLabel(value) {
  return value.replace(/\r\n?/gu, "\n").trim();
}

function stripMathDelimiters(label, type) {
  if (type !== "math") return label;
  const match = /^\$(.*)\$$/su.exec(label);
  return match?.[1]?.trim() || label;
}

function asDelimitedMath(label) {
  if (/^\$.*\$$/su.test(label)) return label;
  return `$${label}$`;
}

async function readBoundedResponse(response, maximumBytes) {
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maximumBytes) {
    throw recognitionError(503, "recognition_invalid_response", "Handwriting recognition returned too much data");
  }
  return buffer.toString("utf8");
}

function validateId(value, index) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw recognitionError(400, "invalid_recognition", `strokes[${index}].id must be a non-empty string of at most 200 characters`);
  }
  return value.trim();
}

function validateCoordinate(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 4096) {
    throw recognitionError(400, "invalid_recognition", `${name} must be a finite page coordinate`);
  }
  return value;
}

function validateNumber(value, name, minimum, maximum) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < minimum || number > maximum) {
    throw new RangeError(`${name} must be from ${minimum} through ${maximum}`);
  }
  return number;
}

function validateLanguage(value) {
  if (typeof value !== "string" || !/^[A-Za-z]{2,3}_[A-Za-z]{2}$/u.test(value)) {
    throw new RangeError("MYSCRIPT_LANGUAGE must use a language_REGION code such as en_US");
  }
  return value;
}

function validateApiUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new RangeError("MYSCRIPT_API_URL must be a valid HTTPS URL");
  }
  if (url.protocol !== "https:") throw new RangeError("MYSCRIPT_API_URL must use HTTPS");
  return url.href;
}

function normalizeOptionalSecret(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isFinitePoint(value) {
  return value !== null && typeof value === "object"
    && typeof value.x === "number" && Number.isFinite(value.x)
    && typeof value.y === "number" && Number.isFinite(value.y);
}

function recognitionError(statusCode, code, message) {
  return new AgentSessionError(statusCode, code, message);
}
