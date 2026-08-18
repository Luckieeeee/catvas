import {
  AddTextCommand,
  CanvasTextRenderer,
  TextCanvasEditor,
  createDocument,
} from "../../dist/src/index.js";
import { AgentConnectionView } from "./agent-connection-view.js";
import { formatDate } from "./ui-utils.js";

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

    this.editor = new TextCanvasEditor();
    this.renderer = new CanvasTextRenderer({
      canvas: this.canvas,
      controller: this.editor,
      onChange: () => this.updateStatus(),
      backgroundColor: "#e9e7e1",
      pageColor: "#fffefa",
      boundaryColor: "#cbc8be",
      onToolChange: (tool) => this.updateToolState(tool),
      onAgentCapture: (capture) => this.respondToAgentCapture(capture),
    });
    this.agentConnectionView = new AgentConnectionView({
      root: document,
      api,
      onConnectionChange: (connected) => {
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
        id: this.currentCanvas?.id,
        title,
        expectedVersion: this.currentCanvas?.currentVersion,
        document: this.editor.toJSON(),
      });
      this.captureSavedState(canvas);
    });
  }

  async openCanvas(result) {
    this.agentConnectionView.beginCanvasContext(result.canvas.id);
    this.applySavedCanvas(result);
    this.updateStatus();
  }

  startNew() {
    return this.discardChanges("Discard your unsaved changes and start a new canvas?");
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

  reset() {
    this.agentConnectionView.beginCanvasContext();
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
    this.undoButton.disabled = !this.editor.canUndo() || this.operationInProgress;
    this.redoButton.disabled = !this.editor.canRedo() || this.operationInProgress;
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

  async respondToAgentCapture(capture) {
    await new Promise((resolve) => setTimeout(resolve, 650));
    const subject = capture.plainText.trim();
    const response = capture.recognizedCommand === "question"
      ? subject === ""
        ? "Fake agent: What would you like to know about this area?"
        : `Fake agent: “${truncate(subject, 90)}” is a thoughtful question to explore.`
      : subject === ""
        ? "Fake agent: I captured this area and its annotation."
        : `Fake agent: I captured “${truncate(subject, 90)}”.`;
    this.editor.execute(new AddTextCommand({
      x: capture.suggestedResponseAnchor.x,
      y: capture.suggestedResponseAnchor.y,
      text: response,
      fontFamily: "handwritten",
      fontSize: 48,
      maxWidth: 760,
    }));
  }

  updateToolState(tool) {
    for (const [name, button] of Object.entries(this.toolButtons)) {
      const active = tool === name;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }
}

function truncate(value, length) {
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`;
}
