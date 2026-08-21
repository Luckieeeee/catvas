# Canvas text document

A dependency-free, framework-independent TypeScript model and command engine for a fixed
4096 x 4096 text-and-stroke canvas, plus an optional browser Canvas 2D presentation layer. The model
and controller have no DOM or Canvas API dependencies.

```ts
import {
  AddTextCommand,
  CommandStack,
  createEditorState,
} from "canvas-text-document";

const commands = new CommandStack(createEditorState());
commands.execute(new AddTextCommand({ x: 100, y: 200, text: "Hello" }));
commands.undo();
commands.redo();
```

## Editor controller

`EditorController` (also exported as the `TextCanvasEditor` constructor) is the
rendering-independent public API for applications:

```ts
import { TextCanvasEditor } from "canvas-text-document";

const editor = new TextCanvasEditor();
const unsubscribe = editor.subscribe((event) => {
  render(event.snapshot);
});

editor.beginCreate(100, 200);
editor.commitEdit("Hello");
editor.undo();

const savedDocument = editor.toJSON();
unsubscribe();
editor.destroy();
```

## Canvas 2D renderer

`CanvasTextRenderer` connects a viewport-sized `<canvas>` and native text input to the
public controller API:

```ts
import { CanvasTextRenderer, TextCanvasEditor } from "canvas-text-document";

const controller = new TextCanvasEditor();
const renderer = new CanvasTextRenderer({
  canvas: document.querySelector("canvas")!,
  controller,
});

// Use these for buttons; both commit an active edit before moving history.
renderer.undo();
renderer.redo();

// Remove the input, observer, subscription, and browser event listeners.
renderer.destroy();
controller.destroy();
```

The backing bitmap follows the canvas viewport and `devicePixelRatio`; it is never sized
to the 4096 × 4096 page. One uniform transform initially fits and centers the page, then
preserves its world-space center and relative zoom across `ResizeObserver` updates. Hold
Space and drag to pan. Touchscreen pinch and trackpad pinch zoom around the gesture anchor.
Labels without style fields render exactly as before: normal-weight, left-aligned
`64px sans-serif`. Styled labels can use a bundled handwritten face, another font size,
hard line breaks, and width-constrained wrapping. Measured ascent converts each stored
top-left position to a Canvas baseline. Mouse-wheel and
trackpad scrolling pan the viewport. Pointer hit testing uses measured bounds in reverse
document order plus a forgiving fixed-size screen margin around each text box. Click a
label or its nearby hit area to select it, drag the selection to move it, and
double-click it (or press Enter while selected) to edit it. A selected label also shows
a bottom-right resize handle; drag it to scale the label uniformly from its top-left
anchor.
Vector brush strokes are stored as points relative to an x/y anchor, with a width and color.
Drawing a stroke leaves it unselected so successive marks can be made without selection boxes.
Choose Select to click any object or drag a marquee around several objects; the resulting group
can be moved or uniformly scaled as one undoable operation. A single selected text object keeps
its original selection box and can still be edited with Enter or a double-click.
Single-text create, selection, and edit states share the same textbox geometry and visual
treatment. Selection is renderer-only state and is not serialized. Moves and resize previews
are committed with `TransformObjectsCommand`, so a whole group transform is one undo/redo step.

`CanvasNavigationController` owns the DOM gesture lifecycle and reports viewport changes
back to `CanvasTextRenderer`, keeping pointer movement separate from drawing and text input.

## Viewport geometry

The framework-independent geometry API drives the navigable browser renderer. A transform
can be panned in page units, zoomed around any viewport anchor, resized while preserving
its world-coordinate center, queried for visible world bounds, and constrained to the
fixed page:

```ts
import {
  computeFitTransform,
  constrainViewportToPage,
  panViewport,
  zoomViewport,
} from "canvas-text-document";

let viewport = computeFitTransform(800, 600, 4096, 4096);
viewport = zoomViewport(viewport, 2, { x: 400, y: 300 });
viewport = constrainViewportToPage(panViewport(viewport, 200, 0));
```

These functions are immutable, validate non-finite geometry, and have no DOM or Canvas
API dependencies. Viewport state is deliberately separate from the serialized document
and command history.

Click empty page space to create a label, or double-click a label to edit it. Legacy
single-line labels use the same native `<input>`. A label with `maxWidth` or a hard line
break uses a positioned `<textarea>` with matching font, width, scale, and multiline
height. Enter inserts a line break in the textarea; Ctrl+Enter or Cmd+Enter commits it.
Blur commits and Escape cancels both editors. Empty new text cancels; empty edited text
removes the label.

Applications can style click-created text through `newTextStyle`, or pass the same style
to `beginCreate` / `AddTextCommand`:

```ts
const renderer = new CanvasTextRenderer({
  canvas,
  controller,
  newTextStyle: {
    fontFamily: "handwritten",
    fontSize: 48,
    maxWidth: 480,
  },
});
```

Keyboard history shortcuts are Cmd+Z / Cmd+Shift+Z on macOS and Ctrl+Z / Ctrl+Y /
Ctrl+Shift+Z on Windows and Linux. The documented active-edit policy is **commit first,
then navigate history**.

## Demo

```sh
npm run demo
```

Open `http://127.0.0.1:4173/canvas/`. Individual canvases use a stable
`/canvas/<canvas-id>` URL. The deliberately minimal frontend includes the
canvas viewport, undo/redo controls, and explicit Save and Load controls. Click the paper
to create text; the renderer converts the screen point to page coordinates, ignores clicks
outside the paper, starts the edit session, and commits the native text input on Enter or
blur.

The demo stores canvases in `data/canvases.sqlite`. Nothing is autosaved: the first Save
creates a canvas and version 1, and every later Save appends an immutable version while
updating the canvas's `updated_at` value. Use the canvas and version pickers to load any
saved snapshot. The local app requires Node.js 22.5 or newer for the built-in SQLite API.

### Terminal agent answers

Use **Connect agent** in the demo and paste the generated bootstrap prompt into a
terminal agent. After owner approval, the Agent tool supports the full lasso → `?` →
streamed edit → Accept/Discard flow. A run moves through `idle`, `capturing`,
`thinking`, `streaming`, `review`, and `failed` states. Version 1 operations can add text
or strokes, update node content or presentation, move or scale a node, and remove a node.
All operations stay in an `AgentPreviewPatch`: additions and updates render immediately,
preview-deleted nodes are hidden, and the committed document and history remain untouched.
Documents and nodes receive monotonic runtime revisions that are not part of saved JSON.
Update, transform, and remove operations must include the advertised `expectedRevision`.
Stale operations are skipped and returned in `run.conflict` with the latest node and
revision so the agent can rebase without ending the run.
The inline Stop pill publishes `run.cancelled` and freezes the received preview for Accept
or Discard. Accept executes one `AgentPatchCommand`; undo and redo therefore move the whole
run as one entry. The command applies and reverses only agent-touched nodes, preserving
user commands interleaved during the run. Discard removes only the preview.

Captured nodes, the lasso/response regions, and nodes or regions touched by streamed
operations are locked. Other tools remain usable outside those locks, and committed user
changes are delivered to the agent as revisioned `canvas.changed` events. A disconnect or
timeout retains any partial preview for Accept or Discard while disabling new captures
until reconnection. Stop, Accept, and Discard also exist as focusable DOM controls with a
polite live status region; Escape cancels an unsubmitted capture.

The canvas publishes an ordered `canvas.snapshot` and `run.started` pair with a run ID,
followed by a compatibility `capture.request` containing semantic text/object summaries,
recognized command, suggested response anchor, and, when visual fallback is needed, an
absolute PNG URL. The URL requires the session bearer token. When `image` is `null`,
`semanticContent.text` is authoritative and no image fetch is needed. Editing agents stream
`run.operations` messages and finish with `run.completed`, `run.failed`, or `run.cancelled`.
Every operation is validated for version, type-specific fields, finite page geometry,
message/count limits, monotonic sequence, and unique operation/addition IDs before the
preview changes. Accepted and interleaved user changes publish `canvas.changed`. Legacy answer agents can stream
`capture.response.delta` events with
`{requestId,textDelta}`, then publish `capture.response.completed` with the same request
ID (and optionally a final `text`). `capture.response.failed` accepts
`{requestId,message}`. The generated bootstrap prompt includes the behavioral contract:
answer recognizable questions, otherwise explain the selection concisely, and never
respond that no question was detected. The agent connection is persistent across runs:
after completing a request or observing its `canvas.changed` commit, the agent resumes
long-polling and disconnects only when the canvas owner explicitly ends the session.

### MyScript handwriting recognition

The demo can recognize lasso-selected handwritten text and math through the MyScript
iink REST API before publishing an agent request. Recognition runs only for the existing
question-mark command. A complete text/math result is sent as Markdown with LaTeX and
skips capture upload; unavailable, incomplete, or non-text recognition silently uses the
PNG path above. Credentials stay in the Node server and are never sent to the browser.

Set both required values when starting the demo:

```sh
MYSCRIPT_APPLICATION_KEY=... MYSCRIPT_HMAC_KEY=... npm run demo
```

Optional settings are `MYSCRIPT_API_URL` (the MyScript Cloud recognize endpoint by
default), `MYSCRIPT_LANGUAGE` (`en_US`), `MYSCRIPT_INPUT_DPI` (`96`), and
`MYSCRIPT_TIMEOUT_MS` (`2500`). The server makes one recognition attempt with no retry.
If either credential is absent, the existing PNG workflow remains unchanged.

`beginCreate` and `beginEdit` return detached, frozen initial session values for a
renderer to present. Starting a session cancels any uncommitted session. A complete
session creates at most one command: empty new text cancels, unchanged existing text
is a no-op, and empty existing text removes the node. The original document remains
unchanged until `commitEdit`.

`loadJSON` accepts an already-parsed value. It validates and clones the complete value
before replacing the document, cancels active editing after a successful replacement,
and clears undo and redo history. Validation or cloning failures leave the document,
session, and history intact. Persistence remains host-controlled: use `toJSON()` to get
a detached document and choose storage and string encoding in the host application.

Events are delivered synchronously in subscription order. Re-entrant events are queued
until every subscriber has observed the current event, and listener exceptions do not
escape or prevent later listeners from running. A successful load emits
`document-load`, followed by `edit-session-change` with reason `cancel` when applicable.
A committed document change emits `command-execution` before
`edit-session-change/commit`. Empty creates emit `edit-session-change/cancel` only.
No-op commands and unavailable undo/redo operations emit no document event. Every event
snapshot, `getSnapshot()` result, and returned edit session is detached and deeply
frozen.

After `destroy()`, document reads remain available, repeated destruction is safe, and
mutating operations and new subscriptions throw `EditorDestroyedError`.

## Document format

```ts
interface CanvasTextDocument {
  readonly version: 1;
  readonly page: { readonly width: 4096; readonly height: 4096 };
  readonly nodes: readonly TextNode[];
}

interface TextNode {
  readonly id: string;
  readonly type: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly scale?: number; // Defaults to 1 for existing documents.
  readonly fontFamily?: "sans" | "handwritten"; // Defaults to "sans".
  readonly fontSize?: number; // Defaults to 64.
  readonly maxWidth?: number; // Optional wrapping width in page units.
}

interface StrokeNode {
  readonly id: string;
  readonly type: "stroke";
  readonly x: number;
  readonly y: number;
  readonly points: readonly { x: number; y: number; pressure?: number }[];
  readonly width: number;
  readonly color: string;
  readonly scale?: number;
}
```

Documents accept text and stroke nodes with unique, non-empty IDs and finite anchors in
page bounds. Optional text sizes and wrapping widths must be positive finite numbers.
Strokes require at least one finite relative point, a supported width, and a non-empty
color. `serializeDocument` and `deserializeDocument` validate at the
boundary. Unknown fields are preserved by serialization so compatible extension data can
round-trip without loss.

`AddTextCommand` ignores empty text. `EditTextCommand` also treats an empty replacement as
a no-op; use `RemoveTextCommand` when clearing an existing node. `MoveTextCommand` changes
only a node's coordinates and restores the original coordinates on undo. `ScaleTextCommand`
changes only its uniform scale and supports the same undo/redo behavior. Command history
belongs to `CommandStack` and is never part of a serialized document.

`AddStrokeCommand` creates vector stroke data. `MoveObjectCommand` and `ScaleObjectCommand`
are the shared transform commands used by both object types; the original text command names
remain as backward-compatible subclasses. `TransformObjectsCommand` atomically applies a
move and/or scale to any number of mixed objects.

## Development

```sh
npm test
npm run test:browser
```

The Node tests cover fit transforms, coordinate mapping at several viewport sizes,
viewport/DPR backing sizes, measured baselines, and overlapping-label hit order. The
Playwright smoke tests cover create → export → load → edit → undo/redo, removal through
empty text, cancellation, blur, clipboard paste, IME composition, and the active-edit
history policy.

## Bundled font

- `PatrickHand-Regular.woff2` is bundled under the SIL Open Font License 1.1; its
  `OFL.txt` is shipped beside the font asset.

## Limitations

- Labels use one weight and color; each label can be uniformly scaled.
- Exact glyph bounds and fallback behavior depend on browser font metrics.
- The canvas has an accessible name and the native input is accessible while editing,
  but existing canvas labels have only partial screen-reader accessibility.
