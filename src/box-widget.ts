import { Notice, setIcon } from "obsidian";
import type { HandwritingOcrSettings, Stroke, StrokePoint } from "./types";
import { drawStroke, renderStrokesToPngBase64 } from "./strokes";
import { transcribe, ApiError } from "./api";

const MIN_W = 240;
const MIN_H = 140;
const DEFAULT_W = 420;
const DEFAULT_H = 240;

export interface InkBoxOptions {
  /** Document to append to (supports popout windows via activeDocument). */
  doc: Document;
  /** Bounding rect of the editor, used to size the modal backdrop (viewport px). */
  editorRect: DOMRect;
  /** Initial top-left of the box, in viewport px. */
  left: number;
  top: number;
  settings: HandwritingOcrSettings;
  /** Called with the returned Markdown once transcription succeeds. */
  onCommit: (markdown: string) => void;
  /** Called after the box is dismissed (commit or cancel), for cleanup. */
  onClose: () => void;
}

/**
 * A transient, modal ink-capture overlay. Nothing here is persisted: once
 * committed the strokes are gone and Markdown takes their place. The box is
 * pointer-captured while drawing and sits above a backdrop that swallows stray
 * events, so it "cannot be accidentally tapped out of."
 */
export class InkBox {
  private readonly opts: InkBoxOptions;
  private readonly doc: Document;

  private backdrop!: HTMLElement;
  private overlay!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private busyEl: HTMLElement | null = null;

  private undoBtn!: HTMLButtonElement;
  private redoBtn!: HTMLButtonElement;
  private commitBtn!: HTMLButtonElement;

  // Stroke stacks. `strokes` is committed; `redoStack` holds undone strokes.
  private strokes: Stroke[] = [];
  private redoStack: Stroke[] = [];
  private current: Stroke = [];
  private drawing = false;
  private activePointerId: number | null = null;

  // Content-area size in logical (CSS) pixels.
  private cssW = DEFAULT_W;
  private cssH = DEFAULT_H;
  private dpr = 1;

  private destroyed = false;

  constructor(opts: InkBoxOptions) {
    this.opts = opts;
    this.doc = opts.doc;
    this.settings = opts.settings;
    this.build();
  }

  private settings: HandwritingOcrSettings;

  // ---- construction -------------------------------------------------------

  private build(): void {
    const { doc, editorRect, left, top } = this.opts;
    const win = doc.defaultView ?? window;
    this.dpr = win.devicePixelRatio || 1;

    // Modal backdrop over the editor: swallows pointer events so the caret
    // can't be moved and the box can't be tapped out of.
    this.backdrop = doc.body.createDiv({ cls: "hwocr-backdrop" });
    Object.assign(this.backdrop.style, {
      position: "fixed",
      left: `${editorRect.left}px`,
      top: `${editorRect.top}px`,
      width: `${editorRect.width}px`,
      height: `${editorRect.height}px`,
      zIndex: "29",
      background: "transparent",
      touchAction: "none",
    } as Partial<CSSStyleDeclaration>);
    for (const type of ["pointerdown", "pointermove", "pointerup"]) {
      this.backdrop.addEventListener(type, (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
    }

    // The box itself.
    this.overlay = doc.body.createDiv({ cls: "hwocr-overlay" });
    this.overlay.style.position = "fixed";

    const toolbar = this.overlay.createDiv({ cls: "hwocr-toolbar" });
    this.undoBtn = this.makeIconBtn(toolbar, "undo-2", "Undo", () => this.undo());
    this.redoBtn = this.makeIconBtn(toolbar, "redo-2", "Redo", () => this.redo());
    toolbar.createDiv({ cls: "hwocr-spacer" });
    this.makeIconBtn(toolbar, "x", "Discard", () => this.cancel());
    this.commitBtn = toolbar.createEl("button", {
      cls: "hwocr-btn hwocr-btn-commit",
      text: "Transcribe",
    });
    this.commitBtn.addEventListener("click", () => void this.commit());

    // Drawing surface.
    this.canvas = this.overlay.createEl("canvas", { cls: "hwocr-canvas" });
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("Handwriting OCR: 2D canvas context unavailable.");
    this.ctx = ctx;

    // Resize handle.
    const handle = this.overlay.createDiv({ cls: "hwocr-resize" });
    this.setupResize(handle);

    // Position + size.
    this.overlay.style.left = `${Math.max(4, left)}px`;
    this.overlay.style.top = `${Math.max(4, top)}px`;
    this.resizeCanvas(this.cssW, this.cssH);

    this.setupPointer();
    this.updateButtons();
    this.clampIntoViewport();
  }

  private makeIconBtn(
    parent: HTMLElement,
    icon: string,
    label: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const btn = parent.createEl("button", { cls: "hwocr-btn", attr: { "aria-label": label } });
    setIcon(btn, icon);
    btn.addEventListener("click", onClick);
    return btn;
  }

  // ---- canvas sizing ------------------------------------------------------

  private resizeCanvas(cssW: number, cssH: number): void {
    this.cssW = Math.max(MIN_W, Math.round(cssW));
    this.cssH = Math.max(MIN_H, Math.round(cssH));
    this.canvas.width = Math.round(this.cssW * this.dpr);
    this.canvas.height = Math.round(this.cssH * this.dpr);
    this.canvas.style.width = `${this.cssW}px`;
    this.canvas.style.height = `${this.cssH}px`;
    this.redraw();
  }

  private redraw(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW, this.cssH);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, this.cssW, this.cssH);
    for (const s of this.strokes) drawStroke(ctx, s);
    if (this.current.length) drawStroke(ctx, this.current);
  }

  // ---- pointer capture / drawing -----------------------------------------

  private setupPointer(): void {
    this.canvas.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.canvas.addEventListener("pointermove", (e) => this.onPointerMove(e));
    this.canvas.addEventListener("pointerup", (e) => this.onPointerUp(e));
    this.canvas.addEventListener("pointercancel", (e) => this.onPointerUp(e));
  }

  private pointFrom(e: PointerEvent): StrokePoint {
    const rect = this.canvas.getBoundingClientRect();
    // On iPad, pen pressure is real; mouse reports 0.5 or 0 — substitute a
    // constant so the stroke geometry is stable. This is the only pen-specific
    // knob and it degrades gracefully to mouse.
    let pressure = e.pressure;
    if (e.pointerType === "mouse" || !pressure) pressure = 0.5;
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
      pressure,
    };
  }

  private onPointerDown(e: PointerEvent): void {
    // Palm/finger rejection: only pen and mouse draw. On desktop everything is
    // "mouse"; on iPad we ignore "touch" so a resting palm never inks.
    if (e.pointerType === "touch") return;
    e.preventDefault();
    e.stopPropagation();
    this.canvas.setPointerCapture(e.pointerId);
    this.activePointerId = e.pointerId;
    this.drawing = true;
    this.current = [this.pointFrom(e)];
    this.redraw();
  }

  private onPointerMove(e: PointerEvent): void {
    if (!this.drawing || e.pointerId !== this.activePointerId) return;
    e.preventDefault();
    e.stopPropagation();
    // Coalesced events give the high-frequency samples between animation
    // frames, for smoother strokes.
    const events =
      typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [e];
    for (const ce of events.length ? events : [e]) this.current.push(this.pointFrom(ce));
    this.redraw();
  }

  private onPointerUp(e: PointerEvent): void {
    if (!this.drawing || e.pointerId !== this.activePointerId) return;
    e.preventDefault();
    e.stopPropagation();
    this.drawing = false;
    this.activePointerId = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    if (this.current.length > 1) {
      this.strokes.push(this.current);
      this.redoStack = []; // a new stroke invalidates the redo history
    }
    this.current = [];
    this.redraw();
    this.updateButtons();
  }

  // ---- undo / redo --------------------------------------------------------

  private undo(): void {
    const s = this.strokes.pop();
    if (!s) return;
    this.redoStack.push(s);
    this.redraw();
    this.updateButtons();
  }

  private redo(): void {
    const s = this.redoStack.pop();
    if (!s) return;
    this.strokes.push(s);
    this.redraw();
    this.updateButtons();
  }

  private updateButtons(): void {
    this.undoBtn.disabled = this.strokes.length === 0;
    this.redoBtn.disabled = this.redoStack.length === 0;
    this.commitBtn.disabled = this.strokes.length === 0;
  }

  // ---- resize -------------------------------------------------------------

  private setupResize(handle: HTMLElement): void {
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;

    const onMove = (e: PointerEvent) => {
      e.preventDefault();
      this.resizeCanvas(startW + (e.clientX - startX), startH + (e.clientY - startY));
    };
    const onUp = (e: PointerEvent) => {
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      this.clampIntoViewport();
    };
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      startX = e.clientX;
      startY = e.clientY;
      startW = this.cssW;
      startH = this.cssH;
      handle.setPointerCapture(e.pointerId);
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
    });
  }

  private clampIntoViewport(): void {
    const win = this.doc.defaultView ?? window;
    const rect = this.overlay.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top;
    left = Math.min(left, win.innerWidth - rect.width - 4);
    top = Math.min(top, win.innerHeight - rect.height - 4);
    this.overlay.style.left = `${Math.max(4, left)}px`;
    this.overlay.style.top = `${Math.max(4, top)}px`;
  }

  // ---- commit / cancel ----------------------------------------------------

  private async commit(): Promise<void> {
    if (this.destroyed || this.strokes.length === 0) return;
    const pngBase64 = renderStrokesToPngBase64(this.strokes, this.cssW, this.cssH);
    this.setBusy(true);
    try {
      const markdown = await transcribe(pngBase64, this.settings);
      this.opts.onCommit(markdown);
      this.destroy();
    } catch (err) {
      this.setBusy(false);
      const msg = err instanceof ApiError ? err.message : `Transcription failed: ${String(err)}`;
      new Notice(msg, 8000);
    }
  }

  private cancel(): void {
    this.destroy();
  }

  private setBusy(busy: boolean): void {
    if (busy) {
      if (this.busyEl) return;
      this.busyEl = this.overlay.createDiv({ cls: "hwocr-busy", text: "Transcribing…" });
      this.commitBtn.disabled = true;
    } else {
      this.busyEl?.remove();
      this.busyEl = null;
      this.updateButtons();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.backdrop.remove();
    this.overlay.remove();
    this.opts.onClose();
  }
}
