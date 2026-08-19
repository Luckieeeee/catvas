import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const TEN_MINUTES = 10 * 60 * 1_000;
const THIRTY_MINUTES = 30 * 60 * 1_000;
const TERMINAL_SESSION_RETENTION = 5 * 60 * 1_000;
const TERMINAL_STATUSES = new Set(["expired", "revoked", "disconnected"]);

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
    const session = this.requireSession(sessionId);
    const role = this.authenticate(session, token);
    this.requireStatus(session, "connected");
    const normalized = validateMessage(message, this.maxEventBytes);
    session.lastActivityAt = this.now();
    const event = this.appendEvent(session, { ...normalized, sender: role });
    return { event };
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

  authenticate(session, token) {
    if (tokensEqual(session.ownerToken, token)) return "owner";
    if (session.agentToken !== undefined && tokensEqual(session.agentToken, token)) return "agent";
    throw new AgentSessionError(401, "invalid_token", "The session token is invalid");
  }

  authenticateOwner(session, token) {
    if (!tokensEqual(session.ownerToken, token)) {
      throw new AgentSessionError(401, "invalid_token", "The canvas owner token is invalid");
    }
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

  appendEvent(session, { type, payload, sender }) {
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
    this.resolveWaiters(session);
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

function createBootstrapPrompt(sessionUrl) {
  return [
    "Connect to this local Canvas agent session.",
    "",
    `Session URL: ${sessionUrl}`,
    "",
    "Request access by POSTing JSON to <Session URL>/claim-requests.",
    'Body: {"identity":{"id":"<stable-agent-id>","name":"<display name>"}}',
    "Keep the request open while the canvas owner reviews and approves it.",
    "The approval response returns an agentToken. Keep it in memory and use it as a bearer token to:",
    "- GET <Session URL>/events?cursor=0&wait=25000 to long-poll ordered events.",
    '- POST <Session URL>/events with {"type":"<event-type>","payload":<json>} to publish.',
    "Canvas requests arrive as capture.request events. payload.semanticContent.text is authoritative when payload.image is null.",
    "Only when payload.image is present, fetch payload.image.url exactly once with the same bearer token for additional visual context; do not probe it without authentication.",
    "If payload.semanticContent contains a recognizable question, answer it. Otherwise explain the selected content concisely.",
    "Never reply that no question was detected.",
    "Stream text with capture.response.delta and payload {requestId,textDelta}.",
    "Finish with capture.response.completed and payload {requestId}; alternatively send the entire answer as payload.text on the completed event.",
    "Report failures with capture.response.failed and payload {requestId,message}.",
    "- POST <Session URL>/disconnect to disconnect.",
    "Advance the cursor to the cursor returned by each event poll.",
  ].join("\n");
}
