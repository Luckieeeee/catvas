import { CommandStack } from "./command-stack.js";
import {
  AddTextCommand,
  EditTextCommand,
  RemoveTextCommand,
  type Command,
} from "./commands.js";
import {
  type CanvasTextDocument,
  type TextNode,
  createDocument,
  createEditorState,
  findTextNode,
  validateDocument,
} from "./model.js";

export interface CreateEditSession {
  readonly kind: "create";
  readonly x: number;
  readonly y: number;
  readonly text: "";
}

export interface ExistingEditSession {
  readonly kind: "edit";
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

/** The initial values a renderer should present for an active editing session. */
export type EditSession = CreateEditSession | ExistingEditSession;

export type EditSessionChangeReason = "begin" | "commit" | "cancel";

interface EditorEventBase {
  /** A detached, deeply frozen view of the document after this event. */
  readonly snapshot: Readonly<CanvasTextDocument>;
}

export interface DocumentLoadEvent extends EditorEventBase {
  readonly type: "document-load";
}

export interface CommandExecutionEvent extends EditorEventBase {
  readonly type: "command-execution";
  readonly source: "api" | "edit-session";
}

export interface UndoEvent extends EditorEventBase {
  readonly type: "undo";
}

export interface RedoEvent extends EditorEventBase {
  readonly type: "redo";
}

export interface EditSessionChangeEvent extends EditorEventBase {
  readonly type: "edit-session-change";
  readonly reason: EditSessionChangeReason;
  /** The session that began or ended. This is also detached and frozen. */
  readonly session: Readonly<EditSession>;
}

export type EditorEvent =
  | DocumentLoadEvent
  | CommandExecutionEvent
  | UndoEvent
  | RedoEvent
  | EditSessionChangeEvent;

export type EditorListener = (event: EditorEvent) => void;

export interface TextCanvasEditor {
  loadJSON(value: unknown): void;
  toJSON(): CanvasTextDocument;

  beginCreate(x: number, y: number): EditSession;
  beginEdit(id: string): EditSession;
  commitEdit(text: string): void;
  cancelEdit(): void;

  execute(command: Command): void;
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;

  getSnapshot(): Readonly<CanvasTextDocument>;
  subscribe(listener: EditorListener): () => void;
  destroy(): void;
}

export class EditorDestroyedError extends Error {
  constructor() {
    super("The editor has been destroyed");
    this.name = "EditorDestroyedError";
  }
}

/**
 * Framework-independent owner of document state, command history, and editing sessions.
 *
 * Event order is synchronous and subscription-ordered. A successful load emits
 * `document-load`, then `edit-session-change/cancel` when it displaced a session.
 * A commit that changes the document emits `command-execution` before
 * `edit-session-change/commit`. Empty creates end with `edit-session-change/cancel`.
 * No-op commands and unavailable undo/redo operations emit no document event.
 */
export class EditorController implements TextCanvasEditor {
  private commands: CommandStack;
  private activeSession: EditSession | undefined;
  private readonly listeners = new Set<EditorListener>();
  private readonly eventQueue: EditorEvent[] = [];
  private isEmitting = false;
  private destroyed = false;

  constructor(initialDocument: unknown = createDocument()) {
    validateDocument(initialDocument);
    this.commands = new CommandStack(createEditorState(cloneValue(initialDocument)));
  }

  loadJSON(value: unknown): void {
    this.assertMutable();

    // Complete every fallible operation before replacing any controller state.
    validateDocument(value);
    const document = cloneValue(value);
    validateDocument(document);
    const replacement = new CommandStack(createEditorState(document));
    const cancelled = this.activeSession;

    this.commands = replacement;
    this.activeSession = undefined;
    const events: EditorEvent[] = [
      { type: "document-load", snapshot: this.snapshot() },
    ];
    if (cancelled !== undefined) {
      events.push(this.sessionChangeEvent("cancel", cancelled));
    }
    this.emit(...events);
  }

  toJSON(): CanvasTextDocument {
    return cloneValue(this.commands.state.document);
  }

  beginCreate(x: number, y: number): EditSession {
    this.assertMutable();
    validateCreatePosition(x, y);
    return this.replaceActiveSession({ kind: "create", x, y, text: "" });
  }

  beginEdit(id: string): EditSession {
    this.assertMutable();
    const node = findTextNode(this.commands.state, id);
    if (node === undefined) {
      throw new RangeError(`No text node exists with ID ${JSON.stringify(id)}`);
    }
    return this.replaceActiveSession(sessionFromNode(node));
  }

  commitEdit(text: string): void {
    this.assertMutable();
    if (typeof text !== "string") {
      throw new TypeError("text must be a string");
    }
    const session = this.requireActiveSession();
    this.activeSession = undefined;

    if (session.kind === "create") {
      if (text.length === 0) {
        this.emitSessionChange("cancel", session);
        return;
      }
      this.commitCommand(
        new AddTextCommand({ x: session.x, y: session.y, text }),
        session,
      );
      return;
    } else if (text.length === 0) {
      this.commitCommand(new RemoveTextCommand(session.id), session);
      return;
    } else if (text !== session.text) {
      this.commitCommand(new EditTextCommand(session.id, { text }), session);
      return;
    }

    this.emitSessionChange("commit", session);
  }

  cancelEdit(): void {
    this.assertMutable();
    const session = this.requireActiveSession();
    this.activeSession = undefined;
    this.emitSessionChange("cancel", session);
  }

  execute(command: Command): void {
    this.assertMutable();
    if (!isCommand(command)) {
      throw new TypeError("command must provide do() and undo() methods");
    }
    if (this.applyCommand(command)) {
      this.emit(this.commandExecutionEvent("api"));
    }
  }

  undo(): void {
    this.moveHistory("undo");
  }

  redo(): void {
    this.moveHistory("redo");
  }

  canUndo(): boolean {
    return this.commands.canUndo();
  }

  canRedo(): boolean {
    return this.commands.canRedo();
  }

  getSnapshot(): Readonly<CanvasTextDocument> {
    return this.snapshot();
  }

  subscribe(listener: EditorListener): () => void {
    if (typeof listener !== "function") {
      throw new TypeError("listener must be a function");
    }
    if (this.destroyed) {
      throw new EditorDestroyedError();
    }
    this.listeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) {
        return;
      }
      subscribed = false;
      this.listeners.delete(listener);
    };
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.activeSession = undefined;
    this.commands.clear();
    this.listeners.clear();
    this.eventQueue.length = 0;
  }

  private replaceActiveSession(session: EditSession): EditSession {
    const replaced = this.activeSession;
    this.activeSession = session;
    const events: EditorEvent[] = [];
    if (replaced !== undefined) {
      events.push(this.sessionChangeEvent("cancel", replaced));
    }
    events.push(this.sessionChangeEvent("begin", session));
    this.emit(...events);
    return cloneValue(session, true);
  }

  private requireActiveSession(): EditSession {
    if (this.activeSession === undefined) {
      throw new Error("There is no active edit session");
    }
    return this.activeSession;
  }

  private commitCommand(command: Command, session: EditSession): void {
    const events: EditorEvent[] = [];
    if (this.applyCommand(command)) {
      events.push(this.commandExecutionEvent("edit-session"));
    }
    events.push(this.sessionChangeEvent("commit", session));
    this.emit(...events);
  }

  private applyCommand(command: Command): boolean {
    const before = this.commands.state;
    this.commands.execute(command);
    return this.commands.state !== before;
  }

  private moveHistory(type: "undo" | "redo"): void {
    this.assertMutable();
    const before = this.commands.state;
    this.commands[type]();
    if (this.commands.state !== before) {
      this.emit({ type, snapshot: this.snapshot() });
    }
  }

  private commandExecutionEvent(
    source: CommandExecutionEvent["source"],
  ): CommandExecutionEvent {
    return { type: "command-execution", source, snapshot: this.snapshot() };
  }

  private emitSessionChange(reason: EditSessionChangeReason, session: EditSession): void {
    this.emit(this.sessionChangeEvent(reason, session));
  }

  private sessionChangeEvent(
    reason: EditSessionChangeReason,
    session: EditSession,
  ): EditSessionChangeEvent {
    return {
      type: "edit-session-change",
      reason,
      session: cloneValue(session, true),
      snapshot: this.snapshot(),
    };
  }

  private emit(...events: EditorEvent[]): void {
    this.eventQueue.push(...events);
    if (this.isEmitting) {
      return;
    }

    this.isEmitting = true;
    try {
      while (this.eventQueue.length > 0) {
        const next = this.eventQueue.shift();
        if (next === undefined) {
          continue;
        }
        for (const listener of [...this.listeners]) {
          try {
            listener(next);
          } catch {
            // A subscriber is an observation boundary and cannot roll back state
            // or prevent later subscribers from receiving the event.
          }
        }
      }
    } finally {
      this.isEmitting = false;
    }
  }

  private snapshot(): Readonly<CanvasTextDocument> {
    return cloneValue(this.commands.state.document, true);
  }

  private assertMutable(): void {
    if (this.destroyed) {
      throw new EditorDestroyedError();
    }
  }
}

/** Runtime constructor alias matching the public interface name. */
export const TextCanvasEditor = EditorController;

export function createTextCanvasEditor(initialDocument?: unknown): TextCanvasEditor {
  return initialDocument === undefined
    ? new EditorController()
    : new EditorController(initialDocument);
}

function sessionFromNode(node: TextNode): ExistingEditSession {
  return { kind: "edit", id: node.id, x: node.x, y: node.y, text: node.text };
}

function validateCreatePosition(x: number, y: number): void {
  // Reuse the model boundary so coordinates have exactly the same semantics as commands.
  validateDocument({
    ...createDocument(),
    nodes: [{ id: "session", type: "text", x, y, text: "session" }],
  });
}

function isCommand(value: unknown): value is Command {
  return (
    typeof value === "object" &&
    value !== null &&
    "do" in value &&
    typeof value.do === "function" &&
    "undo" in value &&
    typeof value.undo === "function"
  );
}

function cloneValue<T>(value: T, freeze = false): T {
  const clone = structuredClone(value);
  return freeze ? deepFreeze(clone) : clone;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return value;
  }
  seen.add(value);
  for (const child of Object.values(value)) {
    deepFreeze(child, seen);
  }
  return Object.freeze(value);
}
