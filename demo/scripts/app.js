import { CanvasApi } from "./canvas-api.js";
import { CanvasEditorView } from "./canvas-editor-view.js";
import { CanvasLibraryView } from "./canvas-library-view.js";

const libraryView = document.querySelector("#library-view");
const editorView = document.querySelector("#editor-view");

const api = new CanvasApi();
const editor = new CanvasEditorView({
  root: editorView,
  api,
  onBack: showLibrary,
});
const library = new CanvasLibraryView({
  root: libraryView,
  api,
  onCreate: () => {
    if (editor.startNew()) {
      showEditor();
      editor.selectTitle();
    }
  },
  onOpen: async (result) => {
    await editor.openCanvas(result);
    showEditor();
  },
});

window.addEventListener("pagehide", () => {
  editor.destroy();
}, { once: true });

const canvases = await library.refresh();
if (canvases !== undefined) {
  editor.setCanvasOptions(canvases);
}
editor.updateStatus();

function showEditor() {
  libraryView.hidden = true;
  editorView.hidden = false;
  document.body.dataset.view = "editor";
  requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
}

async function showLibrary() {
  if (!await editor.prepareToLeave()) {
    return;
  }
  editorView.hidden = true;
  libraryView.hidden = false;
  document.body.dataset.view = "library";
  library.showLoading();
  const canvases = await library.refresh();
  if (canvases !== undefined) {
    editor.setCanvasOptions(canvases);
  }
}
