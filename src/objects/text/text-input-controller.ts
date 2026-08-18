import { worldToScreen, type CanvasTransform } from "../../canvas/geometry.js";
import type { EditSession, TextCanvasEditor } from "../../editor/editor-controller.js";
import {
  loadHandwrittenFont,
  textCanvasFont,
  textFontSize,
  textLineHeight,
} from "./text-layout.js";
import {
  LABEL_TEXT_COLOR,
  TEXT_BOX_BACKGROUND_COLOR,
  TEXT_BOX_BORDER_COLOR,
  TEXT_BOX_BORDER_SCREEN,
  TEXT_BOX_OUTLINE_COLOR,
  TEXT_BOX_OUTLINE_SCREEN,
  TEXT_BOX_PADDING_SCREEN,
  TEXT_BOX_RADIUS_SCREEN,
  textObject,
} from "./text-object.js";

export type FinishInputAction = "commit" | "cancel" | "remove";

export interface TextInputHost {
  readonly canvas: HTMLCanvasElement;
  readonly inputParent: HTMLElement;
  getTransform(): CanvasTransform;
}

interface ActiveInput {
  readonly element: HTMLInputElement | HTMLTextAreaElement;
  readonly session: Readonly<EditSession>;
  readonly eventController: AbortController;
  composing: boolean;
}

/** Owns the DOM input used by text edit sessions. */
export class TextInputController {
  private activeInput: ActiveInput | undefined;

  constructor(
    private readonly host: TextInputHost,
    private readonly controller: TextCanvasEditor,
  ) {}

  isActive(): boolean {
    return this.activeInput !== undefined;
  }

  getEditingNodeId(): string | undefined {
    return this.activeInput?.session.kind === "edit" ? this.activeInput.session.id : undefined;
  }

  show(session: Readonly<EditSession>): void {
    this.finish("remove");
    const multiline = session.maxWidth !== undefined || session.text.includes("\n") ||
      session.text.includes("\r");
    const element = multiline
      ? document.createElement("textarea")
      : document.createElement("input");
    if (element instanceof HTMLInputElement) element.type = "text";
    if (element instanceof HTMLTextAreaElement) element.wrap = "soft";
    element.value = session.text;
    element.className = "canvas-text-input";
    element.setAttribute(
      "aria-label",
      session.kind === "create" ? "New canvas label" : "Edit canvas label",
    );
    Object.assign(element.style, {
      position: "fixed",
      zIndex: "2147483647",
      margin: "0",
      minWidth: "0",
      minHeight: "0",
      padding: `${TEXT_BOX_PADDING_SCREEN}px`,
      border: `${TEXT_BOX_BORDER_SCREEN}px solid ${TEXT_BOX_BORDER_COLOR}`,
      borderRadius: `${TEXT_BOX_RADIUS_SCREEN}px`,
      outline: `${TEXT_BOX_OUTLINE_SCREEN}px solid ${TEXT_BOX_OUTLINE_COLOR}`,
      background: TEXT_BOX_BACKGROUND_COLOR,
      color: LABEL_TEXT_COLOR,
      font: textCanvasFont(session),
      fontWeight: "400",
      lineHeight: "normal",
      textAlign: "left",
      transformOrigin: "top left",
      boxSizing: "content-box",
      appearance: "none",
      whiteSpace: multiline ? "pre-wrap" : "normal",
      overflowWrap: multiline ? "break-word" : "normal",
      overflow: "hidden",
      resize: "none",
    });
    const eventController = new AbortController();
    const active: ActiveInput = { element, session, eventController, composing: false };
    this.activeInput = active;
    const listenerOptions = { signal: eventController.signal };
    element.addEventListener("input", this.reposition, listenerOptions);
    element.addEventListener("keydown", this.handleKeyDown as EventListener, listenerOptions);
    element.addEventListener("blur", this.handleBlur as EventListener, listenerOptions);
    element.addEventListener(
      "compositionstart",
      this.handleComposition as EventListener,
      listenerOptions,
    );
    element.addEventListener(
      "compositionend",
      this.handleComposition as EventListener,
      listenerOptions,
    );
    this.host.inputParent.append(element);
    this.reposition();
    if (session.fontFamily === "handwritten") {
      void loadHandwrittenFont().then(this.reposition).catch(() => undefined);
    }
    element.focus({ preventScroll: true });
    element.select();
  }

  readonly reposition = (): void => {
    const active = this.activeInput;
    if (active === undefined) return;
    const transform = this.host.getTransform();
    const rect = this.host.canvas.getBoundingClientRect();
    const point = worldToScreen(active.session, transform);
    active.element.style.left = `${
      rect.left + point.x - TEXT_BOX_PADDING_SCREEN - TEXT_BOX_BORDER_SCREEN
    }px`;
    active.element.style.top = `${
      rect.top + point.y - TEXT_BOX_PADDING_SCREEN - TEXT_BOX_BORDER_SCREEN
    }px`;
    const objectScale = textScale(active.session);
    active.element.style.fontSize = `${textFontSize(active.session) * objectScale * transform.scale}px`;
    active.element.style.lineHeight = active.element instanceof HTMLTextAreaElement
      ? `${textLineHeight(active.session) * objectScale * transform.scale}px`
      : "normal";
    const bounds = textObject.measureBox(
      { ...active.session, text: active.element.value },
      transform.scale,
    );
    active.element.style.width = `${bounds.contentWidth * transform.scale}px`;
    active.element.style.height = `${bounds.contentHeight * transform.scale}px`;
  };

  finish(action: FinishInputAction): void {
    const active = this.activeInput;
    if (active === undefined) return;
    this.activeInput = undefined;
    active.eventController.abort();
    active.element.remove();
    if (action === "commit") {
      this.controller.commitEdit(active.element.value);
    } else if (action === "cancel") {
      this.controller.cancelEdit();
    }
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    const active = this.activeInput;
    if (active === undefined || event.target !== active.element) return;
    const commitWithEnter = active.element instanceof HTMLInputElement || event.metaKey || event.ctrlKey;
    if (
      event.key === "Enter" && commitWithEnter &&
      !event.isComposing && !active.composing
    ) {
      event.preventDefault();
      this.finish("commit");
    } else if (event.key === "Escape") {
      event.preventDefault();
      this.finish("cancel");
    }
  };

  private readonly handleBlur = (event: FocusEvent): void => {
    if (this.activeInput?.element === event.target) this.finish("commit");
  };

  private readonly handleComposition = (event: CompositionEvent): void => {
    const active = this.activeInput;
    if (active !== undefined && event.target === active.element) {
      active.composing = event.type === "compositionstart";
    }
  };
}

function textScale(session: Readonly<EditSession>): number {
  return "scale" in session ? session.scale ?? 1 : 1;
}
