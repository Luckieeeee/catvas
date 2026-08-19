export class CanvasApi {
  listCanvases() {
    return requestJson("/api/canvases");
  }

  getCanvas(id) {
    return requestJson(`/api/canvases/${encodeURIComponent(id)}`);
  }

  saveCanvas(canvas) {
    return requestJson("/api/canvases/save", { method: "POST", json: canvas });
  }

  createAgentSession(canvasId) {
    return requestJson("/api/v1/agent-sessions", { method: "POST", json: { canvasId } });
  }

  getAgentSession(sessionId, ownerToken) {
    return requestJson(agentSessionUrl(sessionId), { token: ownerToken });
  }

  approveAgentClaim(sessionId, ownerToken) {
    return requestJson(`${agentSessionUrl(sessionId)}/claim-requests/approve`, {
      method: "POST",
      token: ownerToken,
    });
  }

  rejectAgentClaim(sessionId, ownerToken) {
    return requestJson(`${agentSessionUrl(sessionId)}/claim-requests/reject`, {
      method: "POST",
      token: ownerToken,
    });
  }

  revokeAgentSession(sessionId, ownerToken, { keepalive = false } = {}) {
    return requestJson(agentSessionUrl(sessionId), {
      method: "DELETE",
      token: ownerToken,
      keepalive,
    });
  }

  uploadAgentCapture(sessionId, ownerToken, blob) {
    return requestJson(`${agentSessionUrl(sessionId)}/captures`, {
      method: "POST",
      token: ownerToken,
      headers: { "Content-Type": "image/png" },
      body: blob,
    });
  }

  recognizeAgentInk(sessionId, ownerToken, strokes) {
    return requestJson(`${agentSessionUrl(sessionId)}/recognitions`, {
      method: "POST",
      token: ownerToken,
      json: { strokes },
    });
  }

  publishAgentEvents(sessionId, ownerToken, messages) {
    return requestJson(`${agentSessionUrl(sessionId)}/events/batch`, {
      method: "POST",
      token: ownerToken,
      json: { messages },
    });
  }

  getAgentEvents(sessionId, ownerToken, cursor, wait = 25_000, signal) {
    return requestJson(`${agentSessionUrl(sessionId)}/events?cursor=${encodeURIComponent(cursor)}&wait=${encodeURIComponent(wait)}`, {
      token: ownerToken,
      signal,
    });
  }
}

async function requestJson(url, { json, token, headers, ...options } = {}) {
  const requestHeaders = { ...headers };
  if (json !== undefined) requestHeaders["Content-Type"] = "application/json";
  if (token !== undefined) requestHeaders.Authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    ...options,
    headers: requestHeaders,
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  if (response.status === 204) return undefined;
  const result = await response.json().catch(() => ({
    error: "The server returned an invalid response",
  }));
  if (!response.ok) {
    const error = new Error(result.error ?? `Request failed (${response.status})`);
    error.code = result.code;
    error.status = response.status;
    throw error;
  }
  return result;
}

function agentSessionUrl(sessionId) {
  return `/api/v1/agent-sessions/${encodeURIComponent(sessionId)}`;
}
