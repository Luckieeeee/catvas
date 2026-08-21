const RUN_TIMEOUT_MS = 2 * 60_000;

export async function requestAgentCapture({ api, connection, capture, responder, signal }) {
  if (connection?.session.status !== "connected") {
    throw new Error("The agent is no longer connected.");
  }
  const sessionId = connection.session.id;
  const ownerToken = connection.ownerToken;
  const requestId = capture.runId ?? crypto.randomUUID();
  const runId = requestId;
  const pollController = new AbortController();
  const abortPoll = () => pollController.abort();
  signal?.addEventListener("abort", abortPoll, { once: true });
  const timeout = setTimeout(abortPoll, RUN_TIMEOUT_MS);
  let cancelled = false;
  responder.onStopRequested?.(async () => {
    if (cancelled) return;
    cancelled = true;
    pollController.abort();
    await api.publishAgentEvents(sessionId, ownerToken, [{
      type: "run.cancelled",
      payload: { version: 1, runId, reason: "owner_cancelled" },
    }]).catch(() => undefined);
  });
  responder.onConflicts?.(async (result) => {
    await api.publishAgentEvents(sessionId, ownerToken, [{
      type: "run.conflict",
      payload: {
        version: 1,
        runId,
        revision: result.revision,
        conflicts: result.conflicts,
      },
    }]);
  });

  try {
    const recognitionStrokes = recognitionStrokesFor(capture.selectedNodes);
    let recognition;
    if (recognitionStrokes.length > 0) {
      try {
        const result = await api.recognizeAgentInk(sessionId, ownerToken, recognitionStrokes);
        if (result?.status === "accepted") recognition = result;
      } catch {
        // Recognition is an optimization. Preserve the image request path on failure.
      }
    }
    if (cancelled) return;

    const typedOnly = recognitionStrokes.length === 0 && capture.plainText.trim().length > 0;
    const semanticOnly = capture.recognizedCommand === "question"
      && (typedOnly || recognition !== undefined);
    const uploaded = semanticOnly
      ? undefined
      : await api.uploadAgentCapture(sessionId, ownerToken, capture.croppedPng.blob);
    if (cancelled) return;

    const requestPayload = createRequestPayload(capture, recognition, uploaded, requestId, runId);
    const published = await api.publishAgentEvents(sessionId, ownerToken, [
      {
        type: "canvas.snapshot",
        payload: {
          version: 1,
          runId,
          document: capture.canvasSnapshot,
          ...runtimeRevisionFields(capture.runtimeSnapshot),
        },
      },
      {
        type: "run.started",
        payload: { version: 1, runId, request: requestPayload },
      },
      // Kept during the protocol transition for add-only agents.
      { type: "capture.request", payload: requestPayload },
    ]);

    await receiveAgentResponse({
      api,
      sessionId,
      ownerToken,
      runId,
      cursor: published.cursor,
      pollController,
      responder,
      isCancelled: () => cancelled,
    });
  } catch (error) {
    if (pollController.signal.aborted && !cancelled) {
      throw new Error(signal?.aborted
        ? "The agent disconnected. Review any partial response."
        : "The agent response timed out. Review any partial response.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abortPoll);
  }
}

export async function publishCanvasChanged({ api, connection, document, runId, runtime }) {
  if (connection?.session.status !== "connected") return;
  await api.publishAgentEvents(connection.session.id, connection.ownerToken, [{
    type: "canvas.changed",
    payload: { version: 1, runId, document, ...runtimeRevisionFields(runtime) },
  }]);
}

function runtimeRevisionFields(runtime) {
  return runtime === undefined
    ? {}
    : { revision: runtime.revision, nodeRevisions: runtime.nodeRevisions };
}

export function recognitionStrokesFor(nodes) {
  return nodes.filter((node) => node.type === "stroke").map((node) => {
    const scale = node.scale ?? 1;
    return {
      id: node.id,
      points: node.points.map((point) => ({
        x: node.x + point.x * scale,
        y: node.y + point.y * scale,
        ...(point.pressure === undefined ? {} : { pressure: point.pressure }),
      })),
    };
  });
}

function createRequestPayload(capture, recognition, uploaded, requestId, runId) {
  const semanticText = [capture.plainText, recognition?.text]
    .filter((value) => typeof value === "string" && value.trim().length > 0)
    .join("\n");
  return {
    requestId,
    runId,
    semanticContent: {
      text: semanticText,
      typedText: capture.plainText,
      ...(recognition === undefined ? {} : {
        recognizedInk: {
          provider: recognition.provider,
          format: recognition.format,
          text: recognition.text,
          blocks: recognition.blocks,
        },
      }),
      objects: capture.selectedNodes.map(semanticAgentObject),
    },
    image: uploaded === undefined
      ? null
      : {
        url: uploaded.capture.imageUrl,
        width: capture.croppedPng.width,
        height: capture.croppedPng.height,
        authentication: "One GET with the bearer session token",
      },
    recognizedCommand: capture.recognizedCommand ?? null,
    responseAnchor: capture.suggestedResponseAnchor,
    instructions: [
      "Answer when the selection contains a recognizable question.",
      "Otherwise explain the selected content concisely.",
      "Treat semanticContent.text as authoritative when image is null.",
      "When image is present, fetch image.url exactly once using the bearer session token.",
      "Never reply that no question was detected.",
      "For canvas edits, stream version 1 CanvasOperation values in run.operations events.",
    ],
  };
}

async function receiveAgentResponse({
  api,
  sessionId,
  ownerToken,
  runId,
  cursor: initialCursor,
  pollController,
  responder,
  isCancelled,
}) {
  let cursor = initialCursor;
  for (;;) {
    if (isCancelled()) return;
    const batch = await api.getAgentEvents(
      sessionId,
      ownerToken,
      cursor,
      25_000,
      pollController.signal,
    );
    cursor = batch.cursor;
    for (const event of batch.events) {
      if (isCancelled() || event.sender !== "agent") continue;
      const eventRunId = event.payload?.runId ?? event.payload?.requestId;
      if (eventRunId !== runId) continue;
      if (dispatchAgentEvent(event, runId, responder)) return;
    }
  }
}

function dispatchAgentEvent(event, runId, responder) {
  if (event === null || typeof event !== "object" || event.payload === null || typeof event.payload !== "object") {
    return false;
  }
  if (event.type === "run.operations") {
    responder.applyOperations({
      version: event.payload.version,
      runId,
      operations: event.payload.operations,
    });
  } else if (event.type === "run.completed") {
    responder.completeOperations();
    return true;
  } else if (event.type === "run.failed") {
    responder.fail(optionalString(event.payload.message));
    return true;
  } else if (event.type === "run.cancelled") {
    responder.cancelled(optionalString(event.payload.message));
    return true;
  } else if (event.type === "capture.response.delta") {
    const delta = event.payload.textDelta ?? event.payload.delta ?? event.payload.text;
    if (typeof delta === "string") responder.appendText(delta);
  } else if (
    event.type === "capture.response.completed"
    || event.type === "capture.response.complete"
    || event.type === "capture.response"
  ) {
    responder.complete(optionalString(event.payload.text));
    return true;
  } else if (
    event.type === "capture.response.failed"
    || event.type === "capture.response.error"
  ) {
    responder.fail(optionalString(event.payload.message));
    return true;
  }
  return false;
}

function semanticAgentObject(node) {
  if (node.type === "text") {
    return { id: node.id, type: node.type, text: node.text };
  }
  return {
    id: node.id,
    type: node.type,
    pointCount: node.points.length,
    color: node.color,
    width: node.width,
  };
}

function optionalString(value) {
  return typeof value === "string" ? value : undefined;
}
