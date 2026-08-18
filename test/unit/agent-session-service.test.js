import assert from "node:assert/strict";
import test from "node:test";

import {
  AgentSessionError,
  AgentSessionService,
} from "../../server/agent-session-service.js";

function createHarness(options = {}) {
  let now = Date.parse("2026-08-17T12:00:00.000Z");
  let id = 0;
  let token = 0;
  const service = new AgentSessionService({
    clock: () => now,
    createId: () => `session-${++id}`,
    createToken: () => `token-${++token}`,
    ...options,
  });
  return {
    service,
    advance(milliseconds) { now += milliseconds; },
  };
}

function createAndClaim(service, canvasId = "canvas-1") {
  const created = service.createSession({ canvasId, baseUrl: "http://127.0.0.1:4173" });
  const claimed = service.claim(created.session.id, "token-2", {
    id: "terminal-1",
    name: "Fake terminal agent",
  });
  return { created, claimed };
}

test("creates a per-canvas session and accepts its one-time claim token", (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const created = service.createSession({
    canvasId: "canvas-1",
    baseUrl: "http://127.0.0.1:4173",
  });

  assert.equal(created.session.status, "waiting");
  assert.equal(created.ownerToken, "token-1");
  assert.match(created.bootstrapPrompt, /One-time 256-bit claim token: token-2/);
  assert.throws(
    () => service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" }),
    (error) => error instanceof AgentSessionError && error.code === "canvas_session_exists",
  );
  assert.throws(
    () => service.claim(created.session.id, "wrong", { id: "fake", name: "Fake" }),
    (error) => error.code === "invalid_token",
  );

  const claimed = service.claim(created.session.id, "token-2", {
    id: "terminal-1",
    name: "Fake terminal agent",
  });
  assert.equal(claimed.session.status, "connected");
  assert.equal(claimed.session.identity.name, "Fake terminal agent");
  assert.equal(claimed.agentToken, "token-3");
  assert.throws(
    () => service.claim(created.session.id, "token-2", { id: "again", name: "Again" }),
    (error) => error.code === "duplicate_claim",
  );
});

test("exchanges ordered events and wakes long polls", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = createAndClaim(service);

  const initial = await service.getEvents(created.session.id, claimed.agentToken, { cursor: 0, waitMs: 0 });
  assert.deepEqual(initial.events.map((event) => event.type), ["agent.connected"]);

  const waiting = service.getEvents(created.session.id, claimed.agentToken, {
    cursor: initial.cursor,
    waitMs: 1_000,
  });
  const published = service.publish(created.session.id, created.ownerToken, {
    type: "canvas.snapshot",
    payload: { version: 1 },
  });
  const received = await waiting;
  assert.equal(received.events[0].cursor, published.event.cursor);
  assert.equal(received.events[0].sender, "owner");

  service.publish(created.session.id, claimed.agentToken, {
    type: "agent.result",
    payload: { ok: true },
  });
  const all = await service.getEvents(created.session.id, created.ownerToken, { cursor: 0, waitMs: 0 });
  assert.deepEqual(all.events.map((event) => event.cursor), [1, 2, 3]);
  assert.deepEqual(all.events.map((event) => event.type), [
    "agent.connected",
    "canvas.snapshot",
    "agent.result",
  ]);
});

test("aborts pending event polls without ending the session", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = createAndClaim(service);
  const controller = new AbortController();
  const poll = service.getEvents(created.session.id, claimed.agentToken, {
    cursor: 1,
    waitMs: 1_000,
    signal: controller.signal,
  });

  controller.abort();
  await assert.rejects(poll, (error) => error.code === "request_aborted");

  const published = service.publish(created.session.id, created.ownerToken, {
    type: "canvas.snapshot",
    payload: { version: 1 },
  });
  assert.equal(published.event.cursor, 2);
});

test("rejects stale cursors, future cursors, and oversized events", (t) => {
  const { service } = createHarness({ maxRetainedEvents: 2, maxEventBytes: 80 });
  t.after(() => service.close());
  const { created, claimed } = createAndClaim(service);
  service.publish(created.session.id, claimed.agentToken, { type: "one", payload: 1 });
  service.publish(created.session.id, claimed.agentToken, { type: "two", payload: 2 });
  service.publish(created.session.id, claimed.agentToken, { type: "three", payload: 3 });

  assert.throws(
    () => service.getEvents(created.session.id, created.ownerToken, { cursor: 0, waitMs: 0 }),
    (error) => error.code === "stale_cursor" && error.details.earliestCursor === 2,
  );
  assert.throws(
    () => service.getEvents(created.session.id, created.ownerToken, { cursor: 99, waitMs: 0 }),
    (error) => error.code === "future_cursor",
  );
  assert.throws(
    () => service.publish(created.session.id, claimed.agentToken, {
      type: "large",
      payload: "x".repeat(100),
    }),
    (error) => error.code === "event_too_large",
  );
});

test("expires unclaimed and inactive sessions and releases the canvas", (t) => {
  const { service, advance } = createHarness({ claimTtlMs: 100, inactivityTtlMs: 200 });
  t.after(() => service.close());

  const waiting = service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" });
  advance(100);
  assert.throws(
    () => service.claim(waiting.session.id, "token-2", { id: "late", name: "Late" }),
    (error) => error.code === "session_expired",
  );

  const created = service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" });
  const claimed = service.claim(created.session.id, "token-4", { id: "agent", name: "Agent" });
  advance(200);
  assert.throws(
    () => service.getSession(created.session.id, claimed.agentToken),
    (error) => error.code === "session_expired",
  );

  const replacement = service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" });
  assert.equal(replacement.session.status, "waiting");
});

test("agent disconnect and owner revocation make credentials unusable", (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = createAndClaim(service);
  const ended = service.disconnect(created.session.id, claimed.agentToken);
  assert.equal(ended.session.status, "disconnected");
  assert.throws(
    () => service.publish(created.session.id, created.ownerToken, { type: "late", payload: null }),
    (error) => error.code === "session_disconnected",
  );

  const next = service.createSession({ canvasId: "canvas-2", baseUrl: "http://localhost:4173" });
  service.revoke(next.session.id, next.ownerToken);
  assert.throws(
    () => service.getSession(next.session.id, next.ownerToken),
    (error) => error.code === "session_revoked",
  );
});
