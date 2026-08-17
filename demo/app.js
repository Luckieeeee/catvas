import { CanvasTextRenderer, TextCanvasEditor } from "../dist/src/index.js";

const canvas = document.querySelector("#canvas");
const undoButton = document.querySelector("#undo");
const redoButton = document.querySelector("#redo");
const status = document.querySelector("#history-status");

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

function updateStatus() {
  undoButton.disabled = !editor.canUndo();
  redoButton.disabled = !editor.canRedo();
  status.textContent = `${editor.canUndo() ? "Undo available" : "Nothing to undo"} · ${
    editor.canRedo() ? "Redo available" : "Nothing to redo"
  }`;
}

window.addEventListener("pagehide", () => {
  renderer.destroy();
  editor.destroy();
}, { once: true });

updateStatus();
