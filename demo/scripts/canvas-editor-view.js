import { CanvasTextRenderer, TextCanvasEditor, createDocument } from "../../dist/src/index.js";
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
    this.textToolButton = root.querySelector("#text-tool");
    this.strokeToolButton = root.querySelector("#stroke-tool");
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

    this.undoButton.addEventListener("click", () => this.renderer.undo());
    this.redoButton.addEventListener("click", () => this.renderer.redo());
    this.saveButton.addEventListener("click", () => this.saveCanvas());
    this.loadButton.addEventListener("click", () => this.loadSelectedCanvas());
    this.newButton.addEventListener("click", () => this.startNew());
    this.textToolButton.addEventListener("click", () => this.renderer.setTool("text"));
    this.strokeToolButton.addEventListener("click", () => this.renderer.setTool("stroke"));
    root.querySelector("#back-to-library").addEventListener("click", onBack);
    this.titleInput.addEventListener("input", () => {
      this.statusError = undefined;
      this.updateStatus();
    });
    this.canvasesSelect.addEventListener("change", () => this.refreshVersionOptions());
    this.updateToolState(this.renderer.getTool());
  }

  destroy() {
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
      this.applySavedCanvas(await this.api.getCanvas(id, version));
    });
  }

  async openCanvas(result) {
    this.applySavedCanvas(result);
    this.canvasesSelect.value = result.canvas.id;
    await this.refreshVersionOptions(result.canvas.currentVersion);
    this.updateStatus();
  }

  startNew() {
    if (this.hasUnsavedChanges() && !window.confirm("Discard your unsaved changes and start a new canvas?")) {
      return false;
    }
    this.reset();
    this.updateStatus();
    return true;
  }

  prepareToLeave() {
    if (!this.hasUnsavedChanges()) {
      return true;
    }
    if (!window.confirm("Leave this canvas and discard your unsaved changes?")) {
      return false;
    }
    this.reset();
    this.updateStatus();
    return true;
  }

  reset() {
    this.editor.loadJSON(createDocument());
    this.currentCanvas = undefined;
    this.loadedVersion = undefined;
    this.savedDocumentJson = undefined;
    this.savedTitle = undefined;
    this.titleInput.value = UNTITLED_CANVAS;
    this.canvasesSelect.value = "";
    this.resetVersionOptions();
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
      this.resetVersionOptions();
      return;
    }
    try {
      const { versions } = await this.api.listVersions(id);
      const requestedVersion = selectedVersion ?? versions[0]?.version;
      replaceOptions(this.versionsSelect, versions.map((version) => ({
        label: `v${version.version} · ${formatDate(version.createdAt)}`,
        value: String(version.version),
      })), requestedVersion === undefined ? "" : String(requestedVersion));
      this.versionsSelect.disabled = versions.length === 0;
      this.loadButton.disabled = versions.length === 0 || this.operationInProgress;
    } catch (error) {
      this.resetVersionOptions();
      this.showError(error.message);
    }
  }

  resetVersionOptions() {
    replaceOptions(this.versionsSelect, [{ label: "Version", value: "" }]);
    this.versionsSelect.disabled = true;
    this.loadButton.disabled = true;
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
      this.saveStatus.classList.add("error");
      this.saveStatus.textContent = this.statusError;
      return;
    }
    this.saveStatus.classList.remove("error");
    if (this.currentCanvas === undefined) {
      this.saveStatus.textContent = this.hasUnsavedChanges() ? "Unsaved canvas" : "Not saved";
      return;
    }
    if (this.hasUnsavedChanges()) {
      this.saveStatus.textContent = `Version ${this.currentCanvas.currentVersion} · Unsaved changes`;
      return;
    }
    if (this.loadedVersion !== this.currentCanvas.currentVersion) {
      this.saveStatus.textContent = `Viewing version ${this.loadedVersion} of ${this.currentCanvas.currentVersion}`;
      return;
    }
    this.saveStatus.textContent = `Version ${this.currentCanvas.currentVersion} · Saved ${formatDate(this.currentCanvas.updatedAt)}`;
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
      this.saveStatus.classList.remove("error");
      this.saveStatus.textContent = message;
    }
    this.updateStatus();
  }

  showError(message) {
    this.statusError = message;
    this.saveStatus.classList.add("error");
    this.saveStatus.textContent = message;
  }

  selectTitle() {
    this.titleInput.select();
  }

  updateToolState(tool) {
    const textActive = tool === "text";
    this.textToolButton.classList.toggle("active", textActive);
    this.textToolButton.setAttribute("aria-pressed", String(textActive));
    this.strokeToolButton.classList.toggle("active", !textActive);
    this.strokeToolButton.setAttribute("aria-pressed", String(!textActive));
    this.toolHelp.textContent = textActive
      ? "Click the page to add text"
      : "Drag on empty page space to draw";
  }
}
