# Canvas text document model

A dependency-free, framework-independent TypeScript model and command engine for a fixed
4096 x 4096 text canvas. It has no DOM or Canvas API dependencies.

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
```

Documents accept only text nodes with unique, non-empty IDs, non-empty text, and finite
coordinates in page bounds. `serializeDocument` and `deserializeDocument` validate at the
boundary. Unknown fields are preserved by serialization so compatible extension data can
round-trip without loss.

`AddTextCommand` ignores empty text. `EditTextCommand` also treats an empty replacement as
a no-op; use `RemoveTextCommand` when clearing an existing node. Command history belongs to
`CommandStack` and is never part of a serialized document.

## Development

```sh
npm test
```
