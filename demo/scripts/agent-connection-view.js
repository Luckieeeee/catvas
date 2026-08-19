const POLL_DELAYS = {
  connected: 2_000,
  waiting: 750,
};

export class AgentConnectionView {
  constructor({ root, api, onConnectionChange = () => {} }) {
    this.api = api;
    this.onConnectionChange = onConnectionChange;
    this.toolButton = root.querySelector("#agent-tool");
    this.connectButton = root.querySelector("#connect-agent");
    this.connectLabel = root.querySelector("#connect-agent-label");
    this.sheet = root.querySelector("#agent-connection-sheet");
    this.status = root.querySelector("#agent-connection-status");
    this.detail = root.querySelector("#agent-connection-detail");
    this.promptPanel = root.querySelector("#agent-prompt-panel");
    this.prompt = root.querySelector("#agent-bootstrap-prompt");
    this.copyPromptButton = root.querySelector("#copy-agent-prompt");
    this.identity = root.querySelector("#agent-identity");
    this.identityName = root.querySelector("#agent-identity-name");
    this.identityId = root.querySelector("#agent-identity-id");
    this.approveButton = root.querySelector("#approve-agent");
    this.rejectButton = root.querySelector("#reject-agent");
    this.disconnectButton = root.querySelector("#disconnect-agent");

    this.connectionCanvasId = createCanvasConnectionId();
    this.contextVersion = 0;
    this.connection = undefined;
    this.pollTimer = undefined;
    this.copyFeedbackTimer = undefined;
    this.creating = false;
    this.reviewing = false;
    this.lastConnected = undefined;
    this.revocation = Promise.resolve();
    this.events = new AbortController();

    const listenerOptions = { signal: this.events.signal };
    this.connectButton.addEventListener("click", () => this.open(), listenerOptions);
    root.querySelector("#close-agent-sheet").addEventListener("click", () => this.sheet.close(), listenerOptions);
    this.copyPromptButton.addEventListener("click", () => this.copyPrompt(), listenerOptions);
    this.approveButton.addEventListener("click", () => this.approveClaim(), listenerOptions);
    this.rejectButton.addEventListener("click", () => this.rejectClaim(), listenerOptions);
    this.disconnectButton.addEventListener("click", () => this.disconnect(), listenerOptions);
    this.render();
  }

  beginCanvasContext(canvasId = createCanvasConnectionId()) {
    this.contextVersion += 1;
    this.connectionCanvasId = canvasId;
    this.trackRevocation(this.revoke({ silent: true }));
  }

  whenIdle() {
    return this.revocation;
  }

  async requestCapture(capture, responder) {
    const connection = this.connection;
    if (connection?.session.status !== "connected") {
      throw new Error("The agent is no longer connected.");
    }
    const sessionId = connection.session.id;
    const ownerToken = connection.ownerToken;
    const requestId = crypto.randomUUID();
    const recognitionStrokes = recognitionStrokesFor(capture.selectedNodes);
    let recognition;
    if (recognitionStrokes.length > 0) {
      try {
        const result = await this.api.recognizeAgentInk(sessionId, ownerToken, recognitionStrokes);
        if (result?.status === "accepted") recognition = result;
      } catch {
        // Recognition is an optimization. Preserve the existing image request path on any failure.
      }
    }
    const typedOnly = recognitionStrokes.length === 0 && capture.plainText.trim().length > 0;
    const semanticOnly = capture.recognizedCommand === "question"
      && (typedOnly || recognition !== undefined);
    const uploaded = semanticOnly
      ? undefined
      : await this.api.uploadAgentCapture(
        sessionId,
        ownerToken,
        capture.croppedPng.blob,
      );
    const semanticText = [capture.plainText, recognition?.text]
      .filter((value) => typeof value === "string" && value.trim().length > 0)
      .join("\n");
    const published = await this.api.publishAgentEvent(sessionId, ownerToken, {
      type: "capture.request",
      payload: {
        requestId,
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
        ],
      },
    });

    let cursor = published.event.cursor;
    for (;;) {
      const batch = await this.api.getAgentEvents(sessionId, ownerToken, cursor);
      cursor = batch.cursor;
      for (const event of batch.events) {
        if (event.sender !== "agent" || event.payload?.requestId !== requestId) continue;
        if (event.type === "capture.response.delta") {
          const delta = event.payload.textDelta ?? event.payload.delta ?? event.payload.text;
          if (typeof delta === "string") responder.appendText(delta);
        } else if (
          event.type === "capture.response.completed" ||
          event.type === "capture.response.complete" ||
          event.type === "capture.response"
        ) {
          responder.complete(typeof event.payload.text === "string" ? event.payload.text : undefined);
          return;
        } else if (
          event.type === "capture.response.failed" ||
          event.type === "capture.response.error"
        ) {
          responder.fail(typeof event.payload.message === "string" ? event.payload.message : undefined);
          return;
        }
      }
    }
  }

  destroy() {
    this.contextVersion += 1;
    this.events.abort();
    clearTimeout(this.copyFeedbackTimer);
    this.trackRevocation(this.revoke({ silent: true, keepalive: true }));
  }

  async open() {
    if (!this.sheet.open) this.sheet.showModal();
    if (this.connection !== undefined || this.creating) {
      this.render();
      return;
    }

    const contextVersion = this.contextVersion;
    const canvasId = this.connectionCanvasId;
    this.creating = true;
    this.render();
    try {
      await this.revocation;
      if (!this.isCurrentContext(contextVersion)) return;
      const result = await this.api.createAgentSession(canvasId);
      if (!this.isCurrentContext(contextVersion)) {
        await this.api.revokeAgentSession(result.session.id, result.ownerToken).catch(() => {});
        return;
      }
      this.connection = result;
      this.schedulePoll(POLL_DELAYS.waiting);
    } catch (error) {
      if (this.isCurrentContext(contextVersion)) this.render({ error: error.message });
    } finally {
      if (this.isCurrentContext(contextVersion)) {
        this.creating = false;
        if (this.connection !== undefined) this.render();
      }
    }
  }

  schedulePoll(delay) {
    this.stopPolling();
    const sessionId = this.connection?.session.id;
    if (sessionId === undefined) return;
    this.pollTimer = setTimeout(() => this.pollStatus(sessionId), delay);
  }

  async pollStatus(sessionId) {
    const connection = this.currentConnection(sessionId);
    if (connection === undefined) return;
    try {
      const { session } = await this.api.getAgentSession(sessionId, connection.ownerToken);
      this.adoptSession(sessionId, session);
    } catch (error) {
      if (this.currentConnection(sessionId) === undefined) return;
      this.connection = undefined;
      this.stopPolling();
      const detail = error.code === "session_expired"
        ? "The connection expired. Create a new prompt to try again."
        : error.code === "session_disconnected"
          ? "The agent ended the connection."
          : "The connection ended. Create a new prompt to reconnect.";
      this.render({ error: detail });
    }
  }

  async copyPrompt() {
    const prompt = this.connection?.bootstrapPrompt;
    if (prompt === undefined) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(prompt);
      copied = true;
    } catch {
      try {
        this.prompt.select();
        copied = document.execCommand("copy");
      } catch {
        // Clipboard access can be denied by the browser or document policy.
      }
    }
    clearTimeout(this.copyFeedbackTimer);
    this.copyPromptButton.textContent = copied ? "Copied" : "Copy failed";
    this.copyFeedbackTimer = setTimeout(() => {
      this.copyPromptButton.textContent = "Copy prompt";
    }, 1_500);
  }

  async disconnect() {
    this.disconnectButton.disabled = true;
    await this.revoke({ silent: false });
  }

  async approveClaim() {
    await this.reviewClaim((sessionId, ownerToken) => this.api.approveAgentClaim(sessionId, ownerToken));
  }

  async rejectClaim() {
    await this.reviewClaim((sessionId, ownerToken) => this.api.rejectAgentClaim(sessionId, ownerToken));
  }

  async reviewClaim(action) {
    const connection = this.connection;
    if (connection?.session.pendingIdentity === undefined || this.reviewing) return;
    this.reviewing = true;
    this.render();
    try {
      const { session } = await action(connection.session.id, connection.ownerToken);
      this.adoptSession(connection.session.id, session);
    } catch (error) {
      if (this.currentConnection(connection.session.id) !== undefined) this.render({ error: error.message });
    } finally {
      this.reviewing = false;
      if (this.currentConnection(connection.session.id) !== undefined) this.render();
    }
  }

  async revoke({ silent, keepalive = false }) {
    const connection = this.connection;
    this.connection = undefined;
    this.creating = false;
    this.stopPolling();
    this.render();
    if (silent && this.sheet.open) this.sheet.close();
    if (connection === undefined) return;
    try {
      await this.api.revokeAgentSession(connection.session.id, connection.ownerToken, { keepalive });
    } catch {
      // The server may already have ended the in-memory session.
    }
    if (!silent) {
      this.render({
        error: "The agent was disconnected from this canvas.",
        errorStatus: "Disconnected",
      });
    }
  }

  render({ error, errorStatus = "Connection ended" } = {}) {
    const session = this.connection?.session;
    const connected = session?.status === "connected";
    const waiting = session?.status === "waiting";
    const pendingIdentity = waiting ? session.pendingIdentity : undefined;

    let state = "idle";
    let status = "Ready to connect";
    let detail = "Only one agent can connect to this open canvas.";
    if (error !== undefined) {
      state = "error";
      status = errorStatus;
      detail = error;
    } else if (this.creating) {
      status = "Preparing a secure prompt…";
      detail = "Creating a one-time connection for this canvas.";
    } else if (connected) {
      state = "connected";
      status = "Agent connected";
      detail = "The connection is active and the Agent tool is enabled.";
    } else if (pendingIdentity !== undefined) {
      state = "approval";
      status = "Review connection request";
      detail = "Approve only if you recognize this agent.";
    } else if (waiting) {
      state = "waiting";
      status = "Waiting for an agent to claim the prompt";
      detail = "Keep this canvas open while your terminal agent connects.";
    }

    const identity = connected ? session.identity : pendingIdentity;
    const prompt = waiting && pendingIdentity === undefined ? this.connection.bootstrapPrompt : "";
    this.toolButton.disabled = !connected;
    this.toolButton.setAttribute("aria-disabled", String(!connected));
    this.toolButton.title = connected
      ? `Connected to ${identity.name}`
      : "Connect an agent to enable this tool";
    this.connectButton.disabled = this.creating;
    this.connectButton.classList.toggle("connected", connected);
    this.connectButton.classList.toggle("waiting", waiting);
    this.connectLabel.textContent = connected
      ? "Agent connected"
      : waiting ? "Waiting for agent" : "Connect agent";

    this.sheet.dataset.state = state;
    this.status.textContent = status;
    this.detail.textContent = detail;
    this.promptPanel.hidden = prompt === "";
    this.prompt.value = prompt;
    this.identity.hidden = identity === undefined;
    this.identityName.textContent = identity?.name ?? "";
    this.identityId.textContent = identity?.id ?? "";
    this.approveButton.hidden = pendingIdentity === undefined;
    this.approveButton.disabled = this.reviewing;
    this.rejectButton.hidden = pendingIdentity === undefined;
    this.rejectButton.disabled = this.reviewing;
    this.disconnectButton.hidden = !waiting && !connected;
    this.disconnectButton.disabled = false;
    if (this.lastConnected !== connected) {
      this.lastConnected = connected;
      this.onConnectionChange(connected);
    }
  }

  currentConnection(sessionId) {
    return this.connection?.session.id === sessionId ? this.connection : undefined;
  }

  adoptSession(sessionId, session) {
    const current = this.currentConnection(sessionId);
    if (current === undefined) return;
    current.session = session;
    this.render();
    this.schedulePoll(POLL_DELAYS[session.status] ?? POLL_DELAYS.waiting);
  }

  isCurrentContext(contextVersion) {
    return this.contextVersion === contextVersion;
  }

  stopPolling() {
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
  }

  trackRevocation(revocation) {
    this.revocation = Promise.all([this.revocation, revocation]).then(() => undefined);
  }
}

function createCanvasConnectionId() {
  return `open-${crypto.randomUUID()}`;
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
