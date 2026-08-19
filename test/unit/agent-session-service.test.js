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

async function createAndClaim(service, canvasId = "canvas-1") {
  const created = service.createSession({ canvasId, baseUrl: "http://127.0.0.1:4173" });
  const claim = service.requestClaim(created.session.id, {
    id: "terminal-1",
    name: "Fake terminal agent",
  });
  service.approveClaim(created.session.id, created.ownerToken);
  const claimed = await claim;
  return { created, claimed };
}

test("requires owner approval and keeps credentials out of the bootstrap prompt", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const created = service.createSession({
    canvasId: "canvas-1",
    baseUrl: "http://127.0.0.1:4173",
  });

  assert.equal(created.session.status, "waiting");
  assert.equal(created.ownerToken, "token-1");
  assert.doesNotMatch(created.bootstrapPrompt, /token-\d|Authorization:|claim token/iu);
  assert.match(created.bootstrapPrompt, /claim-requests/);
  assert.match(created.bootstrapPrompt, /semanticContent\.text is authoritative/);
  assert.match(
    created.bootstrapPrompt,
    /Only when payload\.image is present, fetch payload\.image\.url exactly once.*do not probe it without authentication/,
  );
  assert.match(created.bootstrapPrompt, /persistent connection that supports multiple requests/i);
  assert.match(created.bootstrapPrompt, /Completing a run does not complete the session/i);
  assert.match(created.bootstrapPrompt, /immediately resume long-polling from the latest cursor/i);
  assert.match(created.bootstrapPrompt, /canvas\.changed.*not an instruction to disconnect/i);
  assert.match(created.bootstrapPrompt, /Do not POST .*\/disconnect after finishing a request/i);
  assert.match(created.bootstrapPrompt, /only when the canvas owner explicitly asks to end the agent session/i);
  assert.throws(
    () => service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" }),
    (error) => error instanceof AgentSessionError && error.code === "canvas_session_exists",
  );

  const claim = service.requestClaim(created.session.id, {
    id: "terminal-1",
    name: "Fake terminal agent",
  });
  assert.equal(
    service.getSession(created.session.id, created.ownerToken).session.pendingIdentity.name,
    "Fake terminal agent",
  );
  assert.throws(
    () => service.approveClaim(created.session.id, "wrong"),
    (error) => error.code === "invalid_token",
  );

  service.approveClaim(created.session.id, created.ownerToken);
  const claimed = await claim;
  assert.equal(claimed.session.status, "connected");
  assert.equal(claimed.session.identity.name, "Fake terminal agent");
  assert.equal(claimed.session.pendingIdentity, undefined);
  assert.equal(claimed.agentToken, "token-2");
  assert.throws(
    () => service.requestClaim(created.session.id, { id: "again", name: "Again" }),
    (error) => error.code === "duplicate_claim",
  );
});

test("allows the owner to reject a claim request", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const created = service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" });
  const claim = service.requestClaim(created.session.id, { id: "agent", name: "Agent" });
  const rejected = assert.rejects(claim, (error) => error.code === "claim_rejected");

  const result = service.rejectClaim(created.session.id, created.ownerToken);
  await rejected;
  assert.equal(result.session.status, "waiting");
  assert.equal(result.session.pendingIdentity, undefined);
});

test("exchanges ordered events and wakes long polls", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);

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

test("publishes lifecycle events as one ordered batch", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);
  const waiting = service.getEvents(created.session.id, claimed.agentToken, {
    cursor: 1,
    waitMs: 1_000,
  });
  const published = service.publishBatch(created.session.id, created.ownerToken, [
    { type: "canvas.snapshot", payload: { version: 1, runId: "run-1" } },
    { type: "run.started", payload: { version: 1, runId: "run-1" } },
  ]);
  const received = await waiting;
  assert.deepEqual(received.events.map(({ type }) => type), ["canvas.snapshot", "run.started"]);
  assert.equal(published.cursor, received.cursor);
});

test("rejects event batches without retaining partial cancellation state", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);
  assert.throws(
    () => service.publishBatch(created.session.id, claimed.agentToken, [
      { type: "run.cancelled", payload: { version: 1, runId: "run-atomic" } },
      { type: "run.operations", payload: { version: 1, runId: "run-atomic", operations: [] } },
    ]),
    (error) => error.code === "run_cancelled",
  );
  const received = await service.getEvents(created.session.id, created.ownerToken, {
    cursor: 1,
    waitMs: 0,
  });
  assert.deepEqual(received.events, []);
  assert.doesNotThrow(() => service.publish(created.session.id, claimed.agentToken, {
    type: "run.operations",
    payload: { version: 1, runId: "run-atomic", operations: [] },
  }));
});

test("aborts pending event polls without ending the session", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);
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

test("rejects stale cursors, future cursors, and oversized events", async (t) => {
  const { service } = createHarness({ maxRetainedEvents: 2, maxEventBytes: 80 });
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);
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

test("expires unclaimed and inactive sessions and releases the canvas", async (t) => {
  const { service, advance } = createHarness({ claimTtlMs: 100, inactivityTtlMs: 200 });
  t.after(() => service.close());

  const waiting = service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" });
  advance(100);
  assert.throws(
    () => service.requestClaim(waiting.session.id, { id: "late", name: "Late" }),
    (error) => error.code === "session_expired",
  );

  const created = service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" });
  const claim = service.requestClaim(created.session.id, { id: "agent", name: "Agent" });
  service.approveClaim(created.session.id, created.ownerToken);
  const claimed = await claim;
  advance(200);
  assert.throws(
    () => service.getSession(created.session.id, claimed.agentToken),
    (error) => error.code === "session_expired",
  );

  const replacement = service.createSession({ canvasId: "canvas-1", baseUrl: "http://localhost:4173" });
  assert.equal(replacement.session.status, "waiting");
});

test("agent disconnect and owner revocation make credentials unusable", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);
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

test("capture images require session authentication and are cleared on termination", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);
  assert.doesNotThrow(() => service.authorizeOwnerOperation(created.session.id, created.ownerToken));
  assert.throws(
    () => service.authorizeOwnerOperation(created.session.id, claimed.agentToken),
    (error) => error.code === "invalid_token",
  );
  const stored = service.addCapture(created.session.id, created.ownerToken, {
    bytes: Buffer.from("png bytes"),
    contentType: "image/png",
  });
  assert.match(stored.capture.imageUrl, /\/captures\/capture-1$/);
  assert.throws(
    () => service.getCapture(created.session.id, "capture-1", "wrong"),
    (error) => error.code === "invalid_token",
  );
  assert.equal(
    service.getCapture(created.session.id, "capture-1", claimed.agentToken).bytes.toString(),
    "png bytes",
  );
  service.disconnect(created.session.id, claimed.agentToken);
  assert.throws(
    () => service.getCapture(created.session.id, "capture-1", created.ownerToken),
    (error) => error.code === "session_disconnected",
  );
});

test("owner cancellation rejects later streamed operations for the run", async (t) => {
  const { service } = createHarness();
  t.after(() => service.close());
  const { created, claimed } = await createAndClaim(service);
  service.publish(created.session.id, created.ownerToken, {
    type: "run.cancelled",
    payload: { version: 1, runId: "run-stop" },
  });
  assert.throws(
    () => service.publish(created.session.id, claimed.agentToken, {
      type: "run.operations",
      payload: { version: 1, runId: "run-stop", operations: [] },
    }),
    (error) => error.code === "run_cancelled",
  );
});
