<div align="center">
  <img src="demo/assets/catvas-mark.svg" alt="" width="72" />
  <h1>Catvas</h1>
  <p><strong>An infinite-feeling paper canvas for text and ink — that a terminal agent can read from and draw on.</strong></p>
</div>

Catvas is a local-first canvas app built on a dependency-free TypeScript document model.
You type text, draw strokes, and lasso a handwritten question; a agent running in
your terminal connects over a local session, reads the selection, and streams edits back
onto the page as a reviewable preview you can Accept or Discard.

Everything is stored on your machine in SQLite. Nothing is uploaded unless you explicitly
enable handwriting recognition.

![The Catvas editor with a handwritten equation on the page](docs/images/editor.png)

## What's in the box

- **Text and ink on one page.** A fixed 4096 × 4096 page with text labels and vector brush
  strokes. Pan with Space-drag or scroll, pinch to zoom, select single objects or marquee a
  group, then move or scale the whole selection as one undoable step.
- **A real command engine.** Every change is a command on an undo/redo stack. Group
  transforms and whole agent runs each collapse to a single history entry.
- **Framework-independent core.** The document model, command stack, editor controller, and
  viewport geometry have no DOM or Canvas API dependencies — the Canvas 2D renderer is an
  optional presentation layer on top.
- **Agent edits with review.** Lasso a region, mark it with `?`, and the connected agent
  streams operations that render as a live preview. The committed document and history stay
  untouched until you accept.
- **Versioned local storage.** Saves are explicit and immutable: each Save appends a new
  version you can load back from the library.
- **Optional handwriting recognition.** With MyScript credentials set, handwritten text and
  math in a selection are recognized server-side and sent to the agent as Markdown/LaTeX
  instead of a PNG.

<p align="center">
  <img src="docs/images/library.png" alt="The Catvas library listing saved canvases" width="49%" />
  <img src="docs/images/connect-agent.png" alt="The Connect an agent sheet showing the bootstrap prompt" width="49%" />
</p>

## Install

Requires **Node.js 22.5 or newer** — the app server uses Node's built-in SQLite API.

```bash
git clone <this-repo> catvas
cd catvas
npm install
```

Browser tests additionally need Playwright's Chrome channel:

```bash
npx playwright install chrome
```

## Run it

```bash
npm run demo
```

Then open **http://127.0.0.1:4173/canvas/**. Each editor URL includes the canvas ID,
for example `http://127.0.0.1:4173/canvas/2b64a18a-5c11-4d2a-9d4f-2f3f20cae456`.
Canvases are stored in
`data/canvases.sqlite` under that same ID.

Useful environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4173` | HTTP port for the app server. |
| `CANVAS_DB_PATH` | `data/canvases.sqlite` | SQLite file, or `:memory:` for a throwaway run. |

### Connect a terminal agent

1. Open a canvas and click **Connect agent**.
2. Copy the generated bootstrap prompt and paste it into your terminal agent. It contains
   the local session URL and the full protocol contract — no credentials.
3. Approve the agent's identity when the claim request appears in the sheet.
4. Switch to the **Agent** tool, lasso some content, write `?`, and review the streamed
   result with Accept or Discard.

<p align="center">
  <img src="docs/images/agent-thinking.png" alt="A human asks about selected canvas text while the connected agent is thinking, with a Stop action available" width="49%" />
  <img src="docs/images/agent-review.png" alt="The agent's explanation appears as a preview that the human can Accept or Discard" width="49%" />
</p>
<p align="center"><em>The human can stop generation at any time, then accept or discard the agent's preview before it changes the canvas.</em></p>

The session is persistent: the agent keeps polling across runs and disconnects only when
you end the session.

### Enable handwriting recognition (optional)

```bash
MYSCRIPT_APPLICATION_KEY=... MYSCRIPT_HMAC_KEY=... npm run demo
```

Credentials stay in the Node server and are never sent to the browser. Without them, the
existing PNG capture path is used unchanged. `MYSCRIPT_API_URL`, `MYSCRIPT_LANGUAGE`,
`MYSCRIPT_INPUT_DPI`, and `MYSCRIPT_TIMEOUT_MS` are optional overrides.

## Use it as a library

The core is published as an ES module with TypeScript types, independent of the demo app:

```ts
import { TextCanvasEditor } from "canvas-text-document";

const editor = new TextCanvasEditor();
const unsubscribe = editor.subscribe((event) => render(event.snapshot));

editor.beginCreate(100, 200);
editor.commitEdit("Hello");
editor.undo();

const savedDocument = editor.toJSON();
unsubscribe();
editor.destroy();
```

See [docs/main.md](docs/main.md) for the full API reference: commands, the editor
controller, the Canvas 2D renderer, viewport geometry, the document format, and the agent
event protocol.

## Development

```bash
npm run build          # compile TypeScript to dist/ and copy assets
npm test               # Node unit tests
npm run test:browser   # Playwright browser tests
npm run check          # both suites
```

Regenerate the screenshots in this README (runs the app against an in-memory database):

```bash
node scripts/capture-screenshots.js
```

## Project layout

```
src/        framework-independent model, commands, controller, geometry, renderer
server/     Node app server, SQLite store, agent sessions, MyScript recognition
demo/       browser front end (library, editor, agent connection UI)
test/       Node unit tests and Playwright browser tests
docs/       full reference documentation and README images
```

## Credits

`PatrickHand-Regular.woff2` is bundled under the SIL Open Font License 1.1; its `OFL.txt`
ships beside the font asset in `src/objects/text/assets/`.
