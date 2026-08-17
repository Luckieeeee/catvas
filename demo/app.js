import { CanvasTextRenderer, TextCanvasEditor, createDocument } from "../dist/src/index.js";

const canvas = document.querySelector("#canvas");
const undoButton = document.querySelector("#undo");
const redoButton = document.querySelector("#redo");
const newButton = document.querySelector("#new-canvas");
const saveButton = document.querySelector("#save");
const loadButton = document.querySelector("#load");
const titleInput = document.querySelector("#canvas-title");
const canvasesSelect = document.querySelector("#saved-canvases");
const versionsSelect = document.querySelector("#canvas-versions");
const historyStatus = document.querySelector("#history-status");
const saveStatus = document.querySelector("#save-status");

let currentCanvas;
let loadedVersion;
let savedDocumentJson;
let savedTitle;
let operationInProgress = false;
let statusError;

const editor = new TextCanvasEditor();
const renderer = new CanvasTextRenderer({
  canvas,
  controller: editor,
  onChange: updateStatus,
  backgroundColor: "#e9e7e1",
  pageColor: "#fffefa",
  boundaryColor: "#cbc8be",
});

undoButton.addEventListener("click", () => renderer.undo());
redoButton.addEventListener("click", () => renderer.redo());
saveButton.addEventListener("click", saveCanvas);
loadButton.addEventListener("click", loadCanvas);
newButton.addEventListener("click", startNewCanvas);
titleInput.addEventListener("input", () => {
  statusError = undefined;
  updateStatus();
});
canvasesSelect.addEventListener("change", refreshVersionOptions);

window.addEventListener("pagehide", () => {
  renderer.destroy();
  editor.destroy();
}, { once: true });

await refreshCanvasOptions();
updateStatus();

async function saveCanvas() {
  document.activeElement?.blur();
  await Promise.resolve();
  const title = titleInput.value.trim();
  if (title.length === 0) {
    showError("Give this canvas a title before saving.");
    titleInput.focus();
    return;
  }

  setBusy(true, "Saving…");
  try {
    const result = await fetchJson("/api/canvases/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: currentCanvas?.id,
        title,
        expectedVersion: currentCanvas?.currentVersion,
        document: editor.toJSON(),
      }),
    });
    currentCanvas = result.canvas;
    loadedVersion = currentCanvas.currentVersion;
    savedDocumentJson = documentJson();
    savedTitle = currentCanvas.title;
    titleInput.value = currentCanvas.title;
    await refreshCanvasOptions(currentCanvas.id);
    await refreshVersionOptions(currentCanvas.currentVersion);
  } catch (error) {
    showError(error.message);
  } finally {
    setBusy(false);
    updateStatus();
  }
}

async function loadCanvas() {
  const id = canvasesSelect.value;
  const version = Number(versionsSelect.value);
  if (id === "" || !Number.isInteger(version) || version < 1) {
    return;
  }
  if (hasUnsavedChanges() && !window.confirm("Discard your unsaved changes and load this saved version?")) {
    return;
  }

  setBusy(true, "Loading…");
  try {
    const result = await fetchJson(`/api/canvases/${encodeURIComponent(id)}?version=${version}`);
    editor.loadJSON(result.savedVersion.document);
    currentCanvas = result.canvas;
    loadedVersion = result.savedVersion.version;
    savedDocumentJson = documentJson();
    savedTitle = currentCanvas.title;
    titleInput.value = currentCanvas.title;
  } catch (error) {
    showError(error.message);
  } finally {
    setBusy(false);
    updateStatus();
  }
}

function startNewCanvas() {
  if (hasUnsavedChanges() && !window.confirm("Discard your unsaved changes and start a new canvas?")) {
    return;
  }
  editor.loadJSON(createDocument());
  currentCanvas = undefined;
  loadedVersion = undefined;
  savedDocumentJson = undefined;
  savedTitle = undefined;
  titleInput.value = "Untitled canvas";
  canvasesSelect.value = "";
  resetVersionOptions();
  updateStatus();
}

async function refreshCanvasOptions(selectedId = canvasesSelect.value) {
  try {
    const { canvases } = await fetchJson("/api/canvases");
    canvasesSelect.replaceChildren(new Option("Open saved canvas…", ""));
    for (const savedCanvas of canvases) {
      canvasesSelect.add(new Option(
        `${savedCanvas.title} · v${savedCanvas.currentVersion}`,
        savedCanvas.id,
      ));
    }
    canvasesSelect.value = selectedId ?? "";
  } catch (error) {
    showError(error.message);
  }
}

async function refreshVersionOptions(selectedVersion) {
  const id = canvasesSelect.value;
  if (id === "") {
    resetVersionOptions();
    return;
  }
  try {
    const { versions } = await fetchJson(`/api/canvases/${encodeURIComponent(id)}/versions`);
    versionsSelect.replaceChildren();
    for (const savedVersion of versions) {
      versionsSelect.add(new Option(
        `v${savedVersion.version} · ${formatDate(savedVersion.createdAt)}`,
        String(savedVersion.version),
      ));
    }
    const requested = selectedVersion ?? versions[0]?.version;
    versionsSelect.value = requested === undefined ? "" : String(requested);
    versionsSelect.disabled = versions.length === 0;
    loadButton.disabled = versions.length === 0 || operationInProgress;
  } catch (error) {
    resetVersionOptions();
    showError(error.message);
  }
}

function resetVersionOptions() {
  versionsSelect.replaceChildren(new Option("Version", ""));
  versionsSelect.disabled = true;
  loadButton.disabled = true;
}

function updateStatus() {
  undoButton.disabled = !editor.canUndo() || operationInProgress;
  redoButton.disabled = !editor.canRedo() || operationInProgress;
  historyStatus.textContent = `${editor.canUndo() ? "Undo available" : "Nothing to undo"} · ${
    editor.canRedo() ? "Redo available" : "Nothing to redo"
  }`;

  if (operationInProgress) {
    return;
  }
  if (statusError !== undefined) {
    saveStatus.classList.add("error");
    saveStatus.textContent = statusError;
    return;
  }
  saveStatus.classList.remove("error");
  if (currentCanvas === undefined) {
    saveStatus.textContent = hasUnsavedChanges() ? "Unsaved canvas" : "Not saved";
    return;
  }
  if (hasUnsavedChanges()) {
    saveStatus.textContent = `Version ${currentCanvas.currentVersion} · Unsaved changes`;
    return;
  }
  if (loadedVersion !== currentCanvas.currentVersion) {
    saveStatus.textContent = `Viewing version ${loadedVersion} of ${currentCanvas.currentVersion}`;
    return;
  }
  saveStatus.textContent = `Version ${currentCanvas.currentVersion} · Saved ${formatDate(currentCanvas.updatedAt)}`;
}

function hasUnsavedChanges() {
  if (currentCanvas === undefined) {
    return editor.toJSON().nodes.length > 0 || titleInput.value.trim() !== "Untitled canvas";
  }
  return documentJson() !== savedDocumentJson || titleInput.value.trim() !== savedTitle;
}

function documentJson() {
  return JSON.stringify(editor.toJSON());
}

function setBusy(busy, message) {
  operationInProgress = busy;
  if (busy) {
    statusError = undefined;
  }
  saveButton.disabled = busy;
  newButton.disabled = busy;
  canvasesSelect.disabled = busy;
  versionsSelect.disabled = busy || versionsSelect.value === "";
  loadButton.disabled = busy || canvasesSelect.value === "" || versionsSelect.value === "";
  if (busy) {
    saveStatus.classList.remove("error");
    saveStatus.textContent = message;
  }
  updateStatus();
}

function showError(message) {
  statusError = message;
  saveStatus.classList.add("error");
  saveStatus.textContent = message;
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const result = await response.json().catch(() => ({ error: "The server returned an invalid response" }));
  if (!response.ok) {
    throw new Error(result.error ?? `Request failed (${response.status})`);
  }
  return result;
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}
