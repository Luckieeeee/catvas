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
