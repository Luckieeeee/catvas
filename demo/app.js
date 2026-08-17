import { CanvasTextRenderer, TextCanvasEditor } from "../dist/src/index.js";

const canvas = document.querySelector("#canvas");
const undoButton = document.querySelector("#undo");
const redoButton = document.querySelector("#redo");
const exportButton = document.querySelector("#export");
const importButton = document.querySelector("#import");
const json = document.querySelector("#json");
const status = document.querySelector("#history-status");
const message = document.querySelector("#message");

const editor = new TextCanvasEditor();
const renderer = new CanvasTextRenderer({
  canvas,
  controller: editor,
  onChange: updateStatus,
});

undoButton.addEventListener("click", () => renderer.undo());
redoButton.addEventListener("click", () => renderer.redo());
exportButton.addEventListener("click", () => {
  json.value = JSON.stringify(editor.toJSON(), null, 2);
  showMessage("Document exported.");
});
importButton.addEventListener("click", () => {
  try {
    editor.loadJSON(JSON.parse(json.value));
    showMessage("Document imported.");
  } catch (error) {
    showMessage(error instanceof Error ? error.message : "Could not import document.", true);
  }
});

function updateStatus() {
  undoButton.disabled = !editor.canUndo();
  redoButton.disabled = !editor.canRedo();
  status.textContent = `${editor.canUndo() ? "Undo available" : "Nothing to undo"} · ${
    editor.canRedo() ? "Redo available" : "Nothing to redo"
  }`;
}

function showMessage(text, error = false) {
  message.textContent = text;
  message.classList.toggle("error", error);
}

window.addEventListener("pagehide", () => {
  renderer.destroy();
  editor.destroy();
}, { once: true });

updateStatus();
