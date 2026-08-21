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
    const canvasId = crypto.randomUUID();
    if (editor.startNew(canvasId)) {
      showEditor();
      setCanvasUrl(canvasId);
      editor.selectTitle();
    }
  },
  onOpen: async (result) => {
    await editor.openCanvas(result);
    showEditor();
    setCanvasUrl(result.canvas.id);
  },
});

window.addEventListener("pagehide", () => {
  editor.destroy();
}, { once: true });

const initialCanvasId = canvasIdFromUrl();
if (initialCanvasId === undefined) {
  await library.refresh();
} else {
  try {
    await editor.openCanvas(await api.getCanvas(initialCanvasId));
    showEditor();
  } catch {
    history.replaceState(null, "", "/canvas/");
    await library.refresh();
  }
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
  history.pushState(null, "", "/canvas/");
  library.showLoading();
  await library.refresh();
}

function setCanvasUrl(canvasId) {
  history.pushState(null, "", `/canvas/${encodeURIComponent(canvasId)}`);
}

function canvasIdFromUrl() {
  const match = /^\/canvas\/([^/]+)\/?$/.exec(location.pathname);
  return match === null ? undefined : decodeURIComponent(match[1]);
}
