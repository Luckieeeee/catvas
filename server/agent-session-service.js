import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { createBootstrapPrompt } from "./agent-bootstrap-prompt.js";

const TEN_MINUTES = 10 * 60 * 1_000;
const THIRTY_MINUTES = 30 * 60 * 1_000;
const TERMINAL_SESSION_RETENTION = 5 * 60 * 1_000;
const TERMINAL_STATUSES = new Set(["expired", "revoked", "disconnected"]);
const OWNER_EVENT_TYPES = new Set([
  "canvas.snapshot", "canvas.changed", "run.started", "run.cancelled",
  "run.conflict", "capture.request",
]);
const AGENT_EVENT_TYPES = new Set([
  "run.operations", "run.completed", "run.failed", "run.cancelled",
  "capture.response.delta", "capture.response.completed", "capture.response.complete",
  "capture.response", "capture.response.failed", "capture.response.error",
]);

export class AgentSessionError extends Error {
  constructor(statusCode, code, message, details = {}) {
    super(message);
    this.name = "AgentSessionError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class AgentSessionService {
  constructor({
    clock = () => new Date(),
    createId = randomUUID,
    createToken = () => randomBytes(32).toString("base64url"),
    claimTtlMs = TEN_MINUTES,
    inactivityTtlMs = THIRTY_MINUTES,
    maxEventBytes = 64 * 1_024,
    maxRetainedEvents = 1_000,
    maxLongPollMs = 25_000,
    maxCaptureBytes = 8 * 1_024 * 1_024,
  } = {}) {
    this.clock = clock;
    this.createId = createId;
    this.createToken = createToken;
    this.claimTtlMs = claimTtlMs;
    this.inactivityTtlMs = inactivityTtlMs;
    this.maxEventBytes = maxEventBytes;
    this.maxRetainedEvents = maxRetainedEvents;
    this.maxLongPollMs = maxLongPollMs;
    this.maxCaptureBytes = maxCaptureBytes;
    this.sessions = new Map();
    this.canvasSessions = new Map();
    this.sweepTimer = setInterval(() => this.sweep(), Math.min(60_000, claimTtlMs, inactivityTtlMs));
    this.sweepTimer.unref?.();
  }

  createSession({ canvasId, baseUrl }) {
    const normalizedCanvasId = validateString(canvasId, "canvasId", 200);
    const normalizedBaseUrl = validateBaseUrl(baseUrl);
    this.sweep();

    const existingId = this.canvasSessions.get(normalizedCanvasId);
    const existing = existingId === undefined ? undefined : this.sessions.get(existingId);
    if (existing !== undefined && (existing.status === "waiting" || existing.status === "connected")) {
      throw new AgentSessionError(409, "canvas_session_exists", "This canvas already has an agent session", {
        sessionId: existing.id,
      });
    }

    const now = this.now();
    const id = this.createId();
    const ownerToken = this.createToken();
    const session = {
      id,
      canvasId: normalizedCanvasId,
      baseUrl: normalizedBaseUrl,
      ownerToken,
      agentToken: undefined,
      claimRequest: undefined,
      status: "waiting",
      identity: undefined,
      createdAt: now,
      claimExpiresAt: now + this.claimTtlMs,
      connectedAt: undefined,
      lastActivityAt: undefined,
      terminalAt: undefined,
      events: [],
      nextCursor: 1,
      waiters: new Set(),
      captures: new Map(),
      cancelledRuns: new Set(),
      nextCaptureId: 1,
    };
    this.sessions.set(id, session);
    this.canvasSessions.set(normalizedCanvasId, id);

    const sessionUrl = `${normalizedBaseUrl}/api/v1/agent-sessions/${encodeURIComponent(id)}`;
    return {
      session: this.describe(session),
      ownerToken,
      bootstrapPrompt: createBootstrapPrompt(sessionUrl),
    };
  }

  requestClaim(sessionId, identity, { signal } = {}) {
    const session = this.requireSession(sessionId);
    if (session.status === "connected") {
      throw new AgentSessionError(409, "duplicate_claim", "This agent session has already been claimed");
    }
    this.requireStatus(session, "waiting");
    if (session.claimRequest !== undefined) {
      throw new AgentSessionError(409, "claim_request_exists", "An agent is already waiting for approval");
    }

    const normalizedIdentity = validateIdentity(identity);
    return new Promise((resolve, reject) => {
      const request = {
        identity: normalizedIdentity,
        resolve,
        reject,
        finish: undefined,
        abort: undefined,
      };
      request.finish = (action, value) => {
        if (session.claimRequest !== request) return;
        session.claimRequest = undefined;
        signal?.removeEventListener("abort", request.abort);
        action(value);
      };
      request.abort = () => request.finish(
        reject,
        new AgentSessionError(499, "request_aborted", "The claim request was aborted"),
      );
      session.claimRequest = request;
      signal?.addEventListener("abort", request.abort, { once: true });
      if (signal?.aborted) request.abort();
    });
  }

  approveClaim(sessionId, ownerToken) {
    const session = this.requireSession(sessionId);
    this.authenticateOwner(session, ownerToken);
    this.requireStatus(session, "waiting");
    const request = session.claimRequest;
    if (request === undefined) {
      throw new AgentSessionError(409, "no_claim_request", "No agent is waiting for approval");
    }

    const now = this.now();
    session.status = "connected";
    session.identity = request.identity;
    session.connectedAt = now;
    session.lastActivityAt = now;
    session.agentToken = this.createToken();
    this.appendEvent(session, {
      type: "agent.connected",
      payload: { identity: session.identity },
      sender: "system",
    });

    const agentToken = session.agentToken;
    request.finish(() => request.resolve({
      session: this.describe(session),
      agentToken,
    }));
    return { session: this.describe(session) };
  }

  rejectClaim(sessionId, ownerToken) {
    const session = this.requireSession(sessionId);
    this.authenticateOwner(session, ownerToken);
    this.requireStatus(session, "waiting");
    const request = session.claimRequest;
    if (request === undefined) {
      throw new AgentSessionError(409, "no_claim_request", "No agent is waiting for approval");
    }
    request.finish(request.reject, new AgentSessionError(403, "claim_rejected", "The canvas owner rejected the claim request"));
    return { session: this.describe(session) };
  }

  getSession(sessionId, token) {
    const session = this.requireSession(sessionId);
    this.authenticate(session, token);
    return { session: this.describe(session) };
  }

  authorizeOwnerOperation(sessionId, token) {
    const session = this.requireSession(sessionId);
    this.authenticateOwner(session, token);
    this.requireStatus(session, "connected");
    session.lastActivityAt = this.now();
  }

  publish(sessionId, token, message) {
    const [event] = this.publishEvents(sessionId, token, [message]);
    return { event };
  }

  publishBatch(sessionId, token, messages) {
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 10) {
      throw new AgentSessionError(400, "invalid_event_batch", "Event batches must contain from 1 through 10 messages");
    }
    const events = this.publishEvents(sessionId, token, messages);
    return { events, cursor: events.at(-1).cursor };
  }

  publishEvents(sessionId, token, messages) {
    const session = this.requireSession(sessionId);
    const role = this.authenticate(session, token);
    this.requireStatus(session, "connected");
    const normalizedMessages = messages.map((message) => validateMessage(message, this.maxEventBytes));
    const cancelledRuns = new Set(session.cancelledRuns);
    for (const message of normalizedMessages) this.validateRunEvent(cancelledRuns, role, message);
    session.cancelledRuns = cancelledRuns;
    session.lastActivityAt = this.now();
    const events = normalizedMessages.map((message) =>
      this.appendEvent(session, { ...message, sender: role }, false));
    this.resolveWaiters(session);
    return events;
  }

  validateRunEvent(cancelledRuns, role, message) {
    const allowed = role === "owner" ? OWNER_EVENT_TYPES : AGENT_EVENT_TYPES;
    const reservedForOtherRole = role === "owner" ? AGENT_EVENT_TYPES : OWNER_EVENT_TYPES;
    if (!allowed.has(message.type) && reservedForOtherRole.has(message.type)) {
      throw new AgentSessionError(403, "event_not_allowed", `${role} cannot publish ${message.type} events`);
    }
    const runId = message.payload?.runId;
    if (
      role === "agent" && message.type === "run.operations" &&
      typeof runId === "string" && cancelledRuns.has(runId)
    ) {
      throw new AgentSessionError(409, "run_cancelled", "This canvas run has been cancelled");
    }
    if (message.type === "run.cancelled" && typeof runId === "string") {
      cancelledRuns.add(runId);
    }
  }

  addCapture(sessionId, token, { bytes, contentType }) {
    const session = this.requireSession(sessionId);
    this.authenticateOwner(session, token);
    this.requireStatus(session, "connected");
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      throw new AgentSessionError(400, "invalid_capture", "Capture image bytes are required");
    }
    if (bytes.length > this.maxCaptureBytes) {
      throw new AgentSessionError(413, "capture_too_large", `Capture images must not exceed ${this.maxCaptureBytes} bytes`, {
        maxBytes: this.maxCaptureBytes,
      });
    }
    if (contentType !== "image/png") {
      throw new AgentSessionError(415, "invalid_capture_type", "Capture images must be PNG files");
    }
    const id = `capture-${session.nextCaptureId++}`;
    session.captures.set(id, {
      bytes: Buffer.from(bytes),
      contentType,
      createdAt: this.now(),
    });
    session.lastActivityAt = this.now();
    return {
      capture: {
        id,
        imageUrl: `${session.baseUrl}/api/v1/agent-sessions/${encodeURIComponent(session.id)}/captures/${encodeURIComponent(id)}`,
      },
    };
  }

  getCapture(sessionId, captureId, token) {
    const session = this.requireSession(sessionId);
    this.authenticate(session, token);
    this.requireStatus(session, "connected");
    const id = validateString(captureId, "captureId", 200);
    const capture = session.captures.get(id);
    if (capture === undefined) {
      throw new AgentSessionError(404, "capture_not_found", "Capture image not found");
    }
    session.lastActivityAt = this.now();
    return { bytes: Buffer.from(capture.bytes), contentType: capture.contentType };
  }

  getEvents(sessionId, token, { cursor, waitMs = this.maxLongPollMs, signal } = {}) {
    const session = this.requireSession(sessionId);
    this.authenticate(session, token);
    this.requireStatus(session, "connected");
    const normalizedCursor = validateInteger(cursor, {
      code: "invalid_cursor",
      message: "cursor must be a non-negative integer",
    });
    const normalizedWait = validateInteger(waitMs, {
      code: "invalid_wait",
      maximum: this.maxLongPollMs,
      message: `wait must be an integer from 0 to ${this.maxLongPollMs}`,
    });
    this.validateCursor(session, normalizedCursor);
    session.lastActivityAt = this.now();

    const events = this.eventsAfter(session, normalizedCursor);
    if (events.length > 0 || normalizedWait === 0) {
      return Promise.resolve(this.eventBatch(session, events));
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        cursor: normalizedCursor,
        resolve,
        reject,
        timer: undefined,
        abort: undefined,
      };
      const finish = (action, value) => {
        if (!session.waiters.delete(waiter)) return;
        clearTimeout(waiter.timer);
        signal?.removeEventListener("abort", waiter.abort);
        action(value);
      };
      waiter.finish = finish;
      waiter.abort = () => finish(reject, new AgentSessionError(499, "request_aborted", "The event poll was aborted"));
      waiter.timer = setTimeout(() => {
        this.expireIfDue(session);
        if (session.status !== "connected") return;
        session.lastActivityAt = this.now();
        finish(resolve, this.eventBatch(session, []));
      }, normalizedWait);
      waiter.timer.unref?.();
      session.waiters.add(waiter);
      signal?.addEventListener("abort", waiter.abort, { once: true });
      if (signal?.aborted) waiter.abort();
    });
  }

  disconnect(sessionId, token) {
    const session = this.requireSession(sessionId);
    const role = this.authenticate(session, token);
    this.requireStatus(session, "connected");
    this.terminate(session, role === "agent" ? "disconnected" : "revoked");
    return { session: this.describe(session) };
  }

  revoke(sessionId, ownerToken) {
    const session = this.requireSession(sessionId);
    this.authenticateOwner(session, ownerToken);
    if (session.status === "revoked") return;
    if (TERMINAL_STATUSES.has(session.status)) {
      throw this.terminalError(session);
    }
    this.terminate(session, "revoked");
  }

  sweep() {
    const now = this.now();
    for (const session of this.sessions.values()) {
      this.expireIfDue(session, now);
      if (session.terminalAt !== undefined && now - session.terminalAt >= TERMINAL_SESSION_RETENTION) {
        this.sessions.delete(session.id);
      }
    }
  }

  close() {
    clearInterval(this.sweepTimer);
    for (const session of this.sessions.values()) {
      this.rejectPending(session, new AgentSessionError(503, "service_closed", "The agent session service is closing"));
    }
    this.sessions.clear();
    this.canvasSessions.clear();
  }

  rejectPending(session, error) {
    const claimRequest = session.claimRequest;
    claimRequest?.finish(claimRequest.reject, error);
    this.rejectWaiters(session, error);
  }

  requireSession(sessionId) {
    const id = validateString(sessionId, "sessionId", 200);
    const session = this.sessions.get(id);
    if (session === undefined) {
      throw new AgentSessionError(404, "session_not_found", "Agent session not found");
    }
    this.expireIfDue(session);
    if (TERMINAL_STATUSES.has(session.status)) {
      throw this.terminalError(session);
    }
    return session;
  }

  roleForToken(session, token) {
    if (tokensEqual(session.ownerToken, token)) return "owner";
    if (session.agentToken !== undefined && tokensEqual(session.agentToken, token)) return "agent";
    return undefined;
  }

  authenticate(session, token) {
    const role = this.roleForToken(session, token);
    if (role === undefined) {
      throw new AgentSessionError(401, "invalid_token", "The session token is invalid");
    }
    return role;
  }

  authenticateOwner(session, token) {
    if (!tokensEqual(session.ownerToken, token)) {
      throw new AgentSessionError(401, "invalid_token", "The canvas owner token is invalid");
    }
  }

  isSessionToken(token) {
    if (typeof token !== "string") return false;
    for (const session of this.sessions.values()) {
      if (this.roleForToken(session, token) !== undefined) return true;
    }
    return false;
  }

  requireStatus(session, status) {
    if (session.status === status) return;
    const errors = {
      waiting: ["invalid_session_state", "The agent session is not waiting for a claim"],
      connected: ["not_connected", "The agent session has not been claimed"],
    };
    const [code, message] = errors[status];
    throw new AgentSessionError(409, code, message);
  }

  validateCursor(session, cursor) {
    const earliestCursor = session.events[0]?.cursor ?? session.nextCursor;
    const latestCursor = session.nextCursor - 1;
    if (cursor < earliestCursor - 1) {
      throw new AgentSessionError(409, "stale_cursor", "The event cursor is no longer available", {
        earliestCursor: earliestCursor - 1,
        latestCursor,
      });
    }
    if (cursor > latestCursor) {
      throw new AgentSessionError(400, "future_cursor", "The event cursor is ahead of the session", { latestCursor });
    }
  }

  appendEvent(session, { type, payload, sender }, resolve = true) {
    const event = Object.freeze({
      cursor: session.nextCursor++,
      type,
      payload,
      sender,
      createdAt: toIso(this.now()),
    });
    session.events.push(event);
    if (session.events.length > this.maxRetainedEvents) {
      session.events.splice(0, session.events.length - this.maxRetainedEvents);
    }
    if (resolve) this.resolveWaiters(session);
    return event;
  }

  resolveWaiters(session) {
    for (const waiter of [...session.waiters]) {
      try {
        this.validateCursor(session, waiter.cursor);
        const events = this.eventsAfter(session, waiter.cursor);
        if (events.length > 0) waiter.finish(waiter.resolve, this.eventBatch(session, events));
      } catch (error) {
        waiter.finish(waiter.reject, error);
      }
    }
  }

  rejectWaiters(session, error) {
    for (const waiter of [...session.waiters]) waiter.finish(waiter.reject, error);
  }

  eventsAfter(session, cursor) {
    return session.events.filter((event) => event.cursor > cursor);
  }

  eventBatch(session, events) {
    return {
      events,
      cursor: events.at(-1)?.cursor ?? session.nextCursor - 1,
    };
  }

  expireIfDue(session, now = this.now()) {
    if (session.status === "waiting" && now >= session.claimExpiresAt) {
      this.terminate(session, "expired", now);
    } else if (
      session.status === "connected"
      && now - session.lastActivityAt >= this.inactivityTtlMs
    ) {
      this.terminate(session, "expired", now);
    }
  }

  terminate(session, status, now = this.now()) {
    session.status = status;
    session.agentToken = undefined;
    session.terminalAt = now;
    session.captures.clear();
    if (this.canvasSessions.get(session.canvasId) === session.id) {
      this.canvasSessions.delete(session.canvasId);
    }
    this.rejectPending(session, this.terminalError(session));
  }

  terminalError(session) {
    const messages = {
      expired: "The agent session has expired",
      revoked: "The agent session was revoked",
      disconnected: "The agent disconnected",
    };
    return new AgentSessionError(410, `session_${session.status}`, messages[session.status] ?? "The agent session ended");
  }

  describe(session) {
    return {
      id: session.id,
      canvasId: session.canvasId,
      status: session.status,
      identity: session.identity,
      createdAt: toIso(session.createdAt),
      claimExpiresAt: toIso(session.claimExpiresAt),
      connectedAt: toIso(session.connectedAt),
      lastActivityAt: toIso(session.lastActivityAt),
      latestCursor: session.nextCursor - 1,
      pendingIdentity: session.claimRequest?.identity,
    };
  }

  now() {
    const value = this.clock();
    return value instanceof Date ? value.getTime() : Number(value);
  }
}

function toIso(value) {
  return value === undefined ? undefined : new Date(value).toISOString();
}

function validateIdentity(identity) {
  if (identity === null || typeof identity !== "object" || Array.isArray(identity)) {
    throw new AgentSessionError(400, "invalid_identity", "identity must be an object");
  }
  return Object.freeze({
    id: validateString(identity.id, "identity.id", 120),
    name: validateString(identity.name, "identity.name", 120),
  });
}

function validateMessage(message, maxBytes) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new AgentSessionError(400, "invalid_event", "Event messages must be JSON objects");
  }
  const type = validateString(message.type, "type", 120);
  if (!("payload" in message)) {
    throw new AgentSessionError(400, "invalid_event", "Event messages must include payload");
  }
  const normalized = { type, payload: message.payload };
  const bytes = Buffer.byteLength(JSON.stringify(normalized), "utf8");
  if (bytes > maxBytes) {
    throw new AgentSessionError(413, "event_too_large", `Event messages must not exceed ${maxBytes} bytes`, {
      maxBytes,
    });
  }
  return normalized;
}

function validateInteger(value, { code, message, maximum = Number.MAX_SAFE_INTEGER }) {
  const integer = typeof value === "string" && value !== "" ? Number(value) : value;
  if (!Number.isSafeInteger(integer) || integer < 0 || integer > maximum) {
    throw new AgentSessionError(400, code, message);
  }
  return integer;
}

function validateString(value, name, maximum) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum) {
    throw new AgentSessionError(400, "invalid_request", `${name} must be a non-empty string of at most ${maximum} characters`);
  }
  return value.trim();
}

function validateBaseUrl(value) {
  const string = validateString(value, "baseUrl", 500).replace(/\/$/, "");
  let url;
  try {
    url = new URL(string);
  } catch {
    throw new AgentSessionError(400, "invalid_request", "baseUrl must be a valid URL");
  }
  if (url.protocol !== "http:" || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")) {
    throw new AgentSessionError(400, "invalid_request", "baseUrl must be a localhost HTTP URL");
  }
  return url.origin;
}

function tokensEqual(expected, received) {
  if (typeof expected !== "string" || typeof received !== "string") return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  return left.length === right.length && timingSafeEqual(left, right);
}
