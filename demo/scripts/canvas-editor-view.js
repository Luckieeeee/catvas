import {
  CanvasTextRenderer,
  TextCanvasEditor,
  createDocument,
} from "../../dist/src/index.js";
import { AgentConnectionView } from "./agent-connection-view.js";
import { formatDate } from "./ui-utils.js";
import { canvasTheme } from "./theme.js";

const UNTITLED_CANVAS = "Untitled";

export class CanvasEditorView {
  constructor({ root, api, onBack }) {
    this.api = api;
    this.canvas = root.querySelector("#canvas");
    this.undoButton = root.querySelector("#undo");
    this.redoButton = root.querySelector("#redo");
    this.saveButton = root.querySelector("#save");
    this.titleInput = root.querySelector("#canvas-title");
    this.historyStatus = root.querySelector("#history-status");
    this.saveStatus = root.querySelector("#save-status");
    this.toolButtons = {
      text: root.querySelector("#text-tool"),
      stroke: root.querySelector("#stroke-tool"),
      select: root.querySelector("#select-tool"),
      agent: root.querySelector("#agent-tool"),
    };
    this.operationInProgress = false;
    this.agentRunState = "idle";

    this.editor = new TextCanvasEditor();
    this.renderer = new CanvasTextRenderer({
      canvas: this.canvas,
      controller: this.editor,
      onChange: (document) => {
        this.updateStatus();
        this.notifyActiveAgentOfChange(document);
      },
      ...canvasTheme(),
      onToolChange: (tool) => this.updateToolState(tool),
      onAgentCapture: (capture, responder) => this.respondToAgentCapture(capture, responder),
      onAgentRunStateChange: (state) => this.setAgentRunState(state),
    });
    this.agentConnectionView = new AgentConnectionView({
      root: document,
      api,
      onConnectionChange: (connected) => {
        this.renderer.setAgentConnectionAvailable(connected);
        if (!connected && this.renderer.getTool() === "agent") this.renderer.setTool("select");
      },
    });

    this.undoButton.addEventListener("click", () => this.renderer.undo());
    this.redoButton.addEventListener("click", () => this.renderer.redo());
    this.saveButton.addEventListener("click", () => this.saveCanvas());
    for (const [tool, button] of Object.entries(this.toolButtons)) {
      button.addEventListener("click", () => this.renderer.setTool(tool));
    }
    root.querySelector("#back-to-library").addEventListener("click", onBack);
    this.titleInput.addEventListener("input", () => {
      this.statusError = undefined;
      this.updateStatus();
    });
    this.titleInput.addEventListener("blur", () => {
      this.titleInput.value = this.titleInput.value.trim() || UNTITLED_CANVAS;
      this.updateStatus();
    });
    this.updateToolState(this.renderer.getTool());
  }

  destroy() {
    this.agentConnectionView.destroy();
    this.renderer.destroy();
    this.editor.destroy();
  }

  async saveCanvas() {
    document.activeElement?.blur();
    await Promise.resolve();
    const title = this.titleInput.value;

    await this.runOperation("Saving…", async () => {
      const { canvas } = await this.api.saveCanvas({
        id: this.canvasId,
        title,
        expectedVersion: this.currentCanvas?.currentVersion,
        document: this.editor.toJSON(),
      });
      this.captureSavedState(canvas);
    });
  }

  async openCanvas(result) {
    this.renderer.abandonAgentRun();
    this.canvasId = result.canvas.id;
    this.agentConnectionView.beginCanvasContext(result.canvas.id);
    this.applySavedCanvas(result);
    this.updateStatus();
  }

  startNew(canvasId) {
    if (this.hasUnsavedChanges() &&
      !window.confirm("Discard your unsaved changes and start a new canvas?")) {
      return false;
    }
    this.reset(canvasId);
    return true;
  }

  async prepareToLeave() {
    if (!this.hasUnsavedChanges()) {
      this.reset();
    } else if (!this.discardChanges("Leave this canvas and discard your unsaved changes?")) {
      return false;
    }
    await this.agentConnectionView.whenIdle();
    return true;
  }

  discardChanges(message) {
    if (this.hasUnsavedChanges() && !window.confirm(message)) {
      return false;
    }
    this.reset();
    return true;
  }

  reset(canvasId) {
    this.renderer.abandonAgentRun();
    this.canvasId = canvasId;
    this.agentConnectionView.beginCanvasContext(canvasId);
    this.editor.loadJSON(createDocument());
    this.currentCanvas = undefined;
    this.savedDocumentJson = undefined;
    this.savedTitle = undefined;
    this.titleInput.value = UNTITLED_CANVAS;
    this.updateStatus();
  }

  applySavedCanvas({ canvas, savedVersion }) {
    this.editor.loadJSON(savedVersion.document);
    this.captureSavedState(canvas);
  }

  captureSavedState(canvas) {
    this.canvasId = canvas.id;
    this.currentCanvas = canvas;
    this.savedDocumentJson = this.documentJson();
    this.savedTitle = canvas.title;
    this.titleInput.value = canvas.title;
  }

  async runOperation(message, operation) {
    this.setBusy(true, message);
    try {
      await operation();
    } catch (error) {
      this.showError(error.message);
    } finally {
      this.setBusy(false);
      this.updateStatus();
    }
  }

  updateStatus() {
    const agentBusy = this.agentRunState !== "idle";
    this.undoButton.disabled = !this.editor.canUndo() || this.operationInProgress || agentBusy;
    this.redoButton.disabled = !this.editor.canRedo() || this.operationInProgress || agentBusy;
    this.historyStatus.textContent = `${this.editor.canUndo() ? "Undo available" : "Nothing to undo"} · ${
      this.editor.canRedo() ? "Redo available" : "Nothing to redo"
    }`;

    if (this.operationInProgress) {
      return;
    }
    if (this.statusError !== undefined) {
      this.setSaveStatus(this.statusError, true);
      return;
    }
    if (this.currentCanvas === undefined) {
      this.setSaveStatus(this.hasUnsavedChanges() ? "Unsaved canvas" : "Not saved");
      return;
    }
    if (this.hasUnsavedChanges()) {
      this.setSaveStatus(`Version ${this.currentCanvas.currentVersion} · Unsaved changes`);
      return;
    }
    this.setSaveStatus(`Version ${this.currentCanvas.currentVersion} · Saved ${formatDate(this.currentCanvas.updatedAt)}`);
  }

  hasUnsavedChanges() {
    if (this.currentCanvas === undefined) {
      return this.editor.toJSON().nodes.length > 0 || this.titleInput.value.trim() !== UNTITLED_CANVAS;
    }
    return this.documentJson() !== this.savedDocumentJson || this.titleInput.value.trim() !== this.savedTitle;
  }

  documentJson() {
    return JSON.stringify(this.editor.toJSON());
  }

  setBusy(busy, message) {
    this.operationInProgress = busy;
    if (busy) {
      this.statusError = undefined;
    }
    this.saveButton.disabled = busy;
    if (busy) {
      this.setSaveStatus(message);
    }
    this.updateStatus();
  }

  showError(message) {
    this.statusError = message;
    this.setSaveStatus(message, true);
  }

  setSaveStatus(message, error = false) {
    this.saveStatus.classList.toggle("error", error);
    this.saveStatus.textContent = message;
  }

  selectTitle() {
    this.titleInput.select();
  }

  async respondToAgentCapture(capture, responder) {
    await this.agentConnectionView.requestCapture(capture, responder);
  }

  setAgentRunState(state) {
    this.agentRunState = state;
    this.saveButton.disabled = this.operationInProgress;
    this.updateStatus();
  }

  notifyActiveAgentOfChange(document) {
    const runId = this.renderer?.getAgentRunId();
    if (runId === undefined || this.agentConnectionView === undefined) return;
    const runtime = this.editor.getRuntimeSnapshot();
    void this.agentConnectionView.notifyCanvasChanged(document, runId, runtime).catch(() => undefined);
  }

  updateToolState(tool) {
    for (const [name, button] of Object.entries(this.toolButtons)) {
      const active = tool === name;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }
}
