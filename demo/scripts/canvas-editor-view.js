import { CanvasTextRenderer, TextCanvasEditor, createDocument } from "../../dist/src/index.js";
import { AgentConnectionView } from "./agent-connection-view.js";
import { formatDate, replaceOptions } from "./ui-utils.js";

const UNTITLED_CANVAS = "Untitled canvas";

export class CanvasEditorView {
  constructor({ root, api, onBack }) {
    this.api = api;
    this.canvas = root.querySelector("#canvas");
    this.undoButton = root.querySelector("#undo");
    this.redoButton = root.querySelector("#redo");
    this.newButton = root.querySelector("#new-canvas");
    this.saveButton = root.querySelector("#save");
    this.loadButton = root.querySelector("#load");
    this.titleInput = root.querySelector("#canvas-title");
    this.canvasesSelect = root.querySelector("#saved-canvases");
    this.versionsSelect = root.querySelector("#canvas-versions");
    this.historyStatus = root.querySelector("#history-status");
    this.saveStatus = root.querySelector("#save-status");
    this.toolButtons = {
      text: root.querySelector("#text-tool"),
      stroke: root.querySelector("#stroke-tool"),
      select: root.querySelector("#select-tool"),
    };
    this.toolHelp = root.querySelector("#tool-help");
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
    });
    this.agentConnectionView = new AgentConnectionView({
      root: document,
      api,
      onToolSelected: () => {
        this.toolHelp.textContent = "Agent connected · canvas actions are not available yet";
      },
    });

    this.undoButton.addEventListener("click", () => this.renderer.undo());
    this.redoButton.addEventListener("click", () => this.renderer.redo());
    this.saveButton.addEventListener("click", () => this.saveCanvas());
    this.loadButton.addEventListener("click", () => this.loadSelectedCanvas());
    this.newButton.addEventListener("click", () => this.startNew());
    for (const [tool, button] of Object.entries(this.toolButtons)) {
      button.addEventListener("click", () => this.renderer.setTool(tool));
    }
    root.querySelector("#back-to-library").addEventListener("click", onBack);
    this.titleInput.addEventListener("input", () => {
      this.statusError = undefined;
      this.updateStatus();
    });
    this.canvasesSelect.addEventListener("change", () => this.refreshVersionOptions());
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
    const title = this.titleInput.value.trim();
    if (title.length === 0) {
      this.showError("Give this canvas a title before saving.");
      this.titleInput.focus();
      return;
    }

    await this.runOperation("Saving…", async () => {
      const { canvas } = await this.api.saveCanvas({
        id: this.currentCanvas?.id,
        title,
        expectedVersion: this.currentCanvas?.currentVersion,
        document: this.editor.toJSON(),
      });
      this.captureSavedState(canvas, canvas.currentVersion);
      await this.refreshCanvasOptions(canvas.id);
      await this.refreshVersionOptions(canvas.currentVersion);
    });
  }

  async loadSelectedCanvas() {
    const id = this.canvasesSelect.value;
    const version = Number(this.versionsSelect.value);
    if (id === "" || !Number.isInteger(version) || version < 1) {
      return;
    }
    if (this.hasUnsavedChanges() && !window.confirm("Discard your unsaved changes and load this saved version?")) {
      return;
    }

    await this.runOperation("Loading…", async () => {
      const result = await this.api.getCanvas(id, version);
      if (id !== this.currentCanvas?.id) {
        this.agentConnectionView.beginCanvasContext(id);
      }
      this.applySavedCanvas(result);
    });
  }

  async openCanvas(result) {
    this.agentConnectionView.beginCanvasContext(result.canvas.id);
    this.applySavedCanvas(result);
    this.canvasesSelect.value = result.canvas.id;
    await this.refreshVersionOptions(result.canvas.currentVersion);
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
    this.loadedVersion = undefined;
    this.savedDocumentJson = undefined;
    this.savedTitle = undefined;
    this.titleInput.value = UNTITLED_CANVAS;
    this.canvasesSelect.value = "";
    this.setVersionOptions();
    this.updateStatus();
  }

  applySavedCanvas({ canvas, savedVersion }) {
    this.editor.loadJSON(savedVersion.document);
    this.captureSavedState(canvas, savedVersion.version);
  }

  captureSavedState(canvas, version) {
    this.currentCanvas = canvas;
    this.loadedVersion = version;
    this.savedDocumentJson = this.documentJson();
    this.savedTitle = canvas.title;
    this.titleInput.value = canvas.title;
  }

  async refreshCanvasOptions(selectedId = this.canvasesSelect.value) {
    try {
      const { canvases } = await this.api.listCanvases();
      this.setCanvasOptions(canvases, selectedId);
      return canvases;
    } catch (error) {
      this.showError(error.message);
      return [];
    }
  }

  setCanvasOptions(canvases, selectedId = this.currentCanvas?.id ?? this.canvasesSelect.value) {
    replaceOptions(this.canvasesSelect, [
      { label: "Open saved canvas…", value: "" },
      ...canvases.map((canvas) => ({
        label: `${canvas.title} · v${canvas.currentVersion}`,
        value: canvas.id,
      })),
    ], selectedId ?? "");
  }

  async refreshVersionOptions(selectedVersion) {
    const id = this.canvasesSelect.value;
    if (id === "") {
      this.setVersionOptions();
      return;
    }
    try {
      const { versions } = await this.api.listVersions(id);
      const requestedVersion = selectedVersion ?? versions[0]?.version;
      this.setVersionOptions(versions, requestedVersion);
    } catch (error) {
      this.setVersionOptions();
      this.showError(error.message);
    }
  }

  setVersionOptions(versions = [], selectedVersion) {
    const hasVersions = versions.length > 0;
    const options = hasVersions
      ? versions.map((version) => ({
        label: `v${version.version} · ${formatDate(version.createdAt)}`,
        value: String(version.version),
      }))
      : [{ label: "Version", value: "" }];
    replaceOptions(this.versionsSelect, options, selectedVersion === undefined ? "" : String(selectedVersion));
    this.versionsSelect.disabled = !hasVersions;
    this.loadButton.disabled = !hasVersions || this.operationInProgress;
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
    if (this.loadedVersion !== this.currentCanvas.currentVersion) {
      this.setSaveStatus(`Viewing version ${this.loadedVersion} of ${this.currentCanvas.currentVersion}`);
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
    this.newButton.disabled = busy;
    this.canvasesSelect.disabled = busy;
    this.versionsSelect.disabled = busy || this.versionsSelect.value === "";
    this.loadButton.disabled = busy || this.canvasesSelect.value === "" || this.versionsSelect.value === "";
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

  updateToolState(tool) {
    for (const [name, button] of Object.entries(this.toolButtons)) {
      const active = tool === name;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    this.toolHelp.textContent = tool === "text"
      ? "Click the page to add text"
      : tool === "stroke"
        ? "Drag anywhere on the page to draw"
        : "Click an object or drag around several to select";
  }
}
