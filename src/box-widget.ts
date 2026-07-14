import { Notice, Platform, setIcon } from "obsidian";
import type { HandwritingOcrSettings, Stroke, StrokePoint } from "./types";
import { drawStroke, renderStrokesToPngBase64 } from "./strokes";
import { transcribe, ApiError } from "./api";

const MIN_W = 240;
const MIN_H = 140;
const DEFAULT_W = 420;
const DEFAULT_H = 240;
const MARGIN = 8;

export interface InkBoxOptions {
  /** Document to append to (supports popout windows via activeDocument). */
  doc: Document;
  /** Editor pane rect — the fill area on desktop and a fallback on mobile. */
  editorRect: DOMRect;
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
 *
 * It opens maximized to fill the visible viewport and re-fits whenever that
 * viewport changes. On iPad the soft keyboard is dismissed on open; the
 * keyboard-dismissal reflow fires `visualViewport`'s resize event, which is the
 * signal the box waits on before it reaches full height — so the maximize can
 * never land in the shrunken, keyboard-occupied area.
 */
export class InkBox {
  private readonly opts: InkBoxOptions;
  private readonly doc: Document;
  private readonly win: Window;

  private backdrop!: HTMLElement;
  private overlay!: HTMLElement;
  private toolbarEl!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  // Committed strokes are rendered once onto this offscreen layer; each frame
  // composites this layer + the in-progress stroke, so per-frame cost is
  // independent of how much has already been written.
  private baseCanvas!: HTMLCanvasElement;
  private baseCtx!: CanvasRenderingContext2D;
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

  // Cached at pointerdown so we don't force a layout with a
  // getBoundingClientRect on every sample; renders are throttled to one per
  // animation frame.
  private canvasRect: DOMRect | null = null;
  private rafPending = false;

  // While `autoFit` is true the box tracks the visible viewport (maximize).
  // A manual resize turns it off so the user's size sticks.
  private autoFit = true;
  private destroyed = false;

  private settings: HandwritingOcrSettings;

  constructor(opts: InkBoxOptions) {
    this.opts = opts;
    this.doc = opts.doc;
    this.win = opts.doc.defaultView ?? window;
    this.settings = opts.settings;
    this.dpr = this.win.devicePixelRatio || 1;
    this.build();
  }

  /** Stable reference so add/removeEventListener pair up. */
  private readonly onViewportChange = (): void => this.fitToAvailable();

  // ---- construction -------------------------------------------------------

  private build(): void {
    // Dismiss the iPad soft keyboard first. We then wait on the viewport resize
    // event (see fitToAvailable) rather than a fixed delay before maximizing.
    this.suppressKeyboard();

    const doc = this.doc;

    // Modal backdrop: swallows pointer events so the caret can't be moved and
    // the box can't be tapped out of. Its geometry is set by fitToAvailable.
    this.backdrop = doc.body.createDiv({ cls: "hwocr-backdrop" });
    Object.assign(this.backdrop.style, {
      position: "fixed",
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

    this.toolbarEl = this.overlay.createDiv({ cls: "hwocr-toolbar" });
    this.undoBtn = this.makeIconBtn(this.toolbarEl, "undo-2", "Undo", () => this.undo());
    this.redoBtn = this.makeIconBtn(this.toolbarEl, "redo-2", "Redo", () => this.redo());
    this.toolbarEl.createDiv({ cls: "hwocr-spacer" });
    this.makeIconBtn(this.toolbarEl, "x", "Discard", () => this.cancel());
    this.commitBtn = this.toolbarEl.createEl("button", {
      cls: "hwocr-btn hwocr-btn-commit",
      text: "Transcribe",
    });
    this.commitBtn.addEventListener("click", () => void this.commit());

    // Drawing surface.
    this.canvas = this.overlay.createEl("canvas", { cls: "hwocr-canvas" });
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("Handwriting OCR: 2D canvas context unavailable.");
    this.ctx = ctx;

    // Offscreen layer holding white bg + all committed strokes.
    this.baseCanvas = doc.createElement("canvas");
    const baseCtx = this.baseCanvas.getContext("2d");
    if (!baseCtx) throw new Error("Handwriting OCR: 2D canvas context unavailable.");
    this.baseCtx = baseCtx;

    // Resize handle.
    const handle = this.overlay.createDiv({ cls: "hwocr-resize" });
    this.setupResize(handle);

    this.setupPointer();
    this.updateButtons();

    // Maximize now, and keep re-fitting as the visible viewport changes. The
    // keyboard-dismissal reflow (visualViewport 'resize') is the semaphore that
    // makes the box reach full height exactly when the keyboard is gone.
    this.registerViewportListeners();
    this.fitToAvailable();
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

  /**
   * Dismiss the iPad soft keyboard. It appears because the editor's
   * contenteditable holds focus when the command fires; blurring the active
   * element releases it. The box's own controls are buttons and a canvas
   * (never text inputs), so the keyboard stays down while the box is open.
   */
  private suppressKeyboard(): void {
    const active = this.doc.activeElement;
    if (active instanceof HTMLElement) active.blur();
  }

  // ---- maximize / viewport fit -------------------------------------------

  /** The area the box should fill: the visible viewport on mobile (so it's
   *  keyboard-aware), the editor pane on desktop. */
  private availableRect(): { left: number; top: number; width: number; height: number } {
    const vv = this.win.visualViewport;
    if (Platform.isMobile && vv) {
      return { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height };
    }
    const r = this.opts.editorRect;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }

  private fitToAvailable(): void {
    if (!this.autoFit || this.destroyed) return;
    const a = this.availableRect();

    // Backdrop spans the whole fill area so modality matches what we cover.
    Object.assign(this.backdrop.style, {
      left: `${a.left}px`,
      top: `${a.top}px`,
      width: `${a.width}px`,
      height: `${a.height}px`,
    } as Partial<CSSStyleDeclaration>);

    this.overlay.style.left = `${a.left + MARGIN}px`;
    this.overlay.style.top = `${a.top + MARGIN}px`;

    const outerW = a.width - MARGIN * 2;
    const outerH = a.height - MARGIN * 2;
    const toolbarH = this.toolbarEl.offsetHeight || 36;
    this.resizeCanvas(outerW, outerH - toolbarH);
  }

  private registerViewportListeners(): void {
    const vv = this.win.visualViewport;
    if (vv) {
      vv.addEventListener("resize", this.onViewportChange);
      vv.addEventListener("scroll", this.onViewportChange);
    }
    this.win.addEventListener("resize", this.onViewportChange);
  }

  private removeViewportListeners(): void {
    const vv = this.win.visualViewport;
    if (vv) {
      vv.removeEventListener("resize", this.onViewportChange);
      vv.removeEventListener("scroll", this.onViewportChange);
    }
    this.win.removeEventListener("resize", this.onViewportChange);
  }

  /** Once the user drags the resize handle, stop tracking the viewport so
   *  their chosen size sticks. */
  private stopAutoFit(): void {
    if (!this.autoFit) return;
    this.autoFit = false;
    this.removeViewportListeners();
  }

  // ---- canvas sizing ------------------------------------------------------

  private resizeCanvas(cssW: number, cssH: number): void {
    this.cssW = Math.max(MIN_W, Math.round(cssW));
    this.cssH = Math.max(MIN_H, Math.round(cssH));
    const dw = Math.round(this.cssW * this.dpr);
    const dh = Math.round(this.cssH * this.dpr);
    this.canvas.width = dw;
    this.canvas.height = dh;
    this.canvas.style.width = `${this.cssW}px`;
    this.canvas.style.height = `${this.cssH}px`;
    this.baseCanvas.width = dw;
    this.baseCanvas.height = dh;
    this.canvasRect = null;
    this.redrawAll();
  }

  /** Re-render every committed stroke onto the base layer, then composite.
   *  Structural changes only (resize, undo, redo) — never per drawing frame. */
  private redrawAll(): void {
    this.rebuildBase();
    this.render();
  }

  private rebuildBase(): void {
    const b = this.baseCtx;
    b.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    b.clearRect(0, 0, this.cssW, this.cssH);
    b.fillStyle = "#ffffff";
    b.fillRect(0, 0, this.cssW, this.cssH);
    for (const s of this.strokes) drawStroke(b, s);
  }

  /** Draw one finished stroke onto the base layer incrementally (O(stroke)),
   *  so committing a stroke never re-renders the whole passage. */
  private appendToBase(stroke: Stroke): void {
    this.baseCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    drawStroke(this.baseCtx, stroke);
  }

  /** Per-frame composite: the committed base layer + the in-progress stroke.
   *  Constant cost regardless of how many strokes are already committed. */
  private render(): void {
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.baseCanvas, 0, 0);
    if (this.current.length) {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      drawStroke(ctx, this.current);
    }
  }

  /** Coalesce many pointer samples into a single paint per animation frame. */
  private scheduleRender(): void {
    if (this.rafPending) return;
    this.rafPending = true;
    this.win.requestAnimationFrame(() => {
      this.rafPending = false;
      if (!this.destroyed) this.render();
    });
  }

  // ---- pointer capture / drawing -----------------------------------------

  private setupPointer(): void {
    this.canvas.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.canvas.addEventListener("pointermove", (e) => this.onPointerMove(e));
    this.canvas.addEventListener("pointerup", (e) => this.onPointerUp(e));
    this.canvas.addEventListener("pointercancel", (e) => this.onPointerUp(e));
  }

  private pointFrom(e: PointerEvent): StrokePoint {
    const rect = this.canvasRect ?? (this.canvasRect = this.canvas.getBoundingClientRect());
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
    // Cache the canvas rect for the duration of this stroke — it can't move
    // while the pointer is captured, so we skip the per-sample layout read.
    this.canvasRect = this.canvas.getBoundingClientRect();
    this.current = [this.pointFrom(e)];
    this.scheduleRender();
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
    this.scheduleRender();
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
      this.appendToBase(this.current); // incremental — no full re-render
    }
    this.current = [];
    this.canvasRect = null;
    this.render();
    this.updateButtons();
  }

  // ---- undo / redo --------------------------------------------------------

  private undo(): void {
    const s = this.strokes.pop();
    if (!s) return;
    this.redoStack.push(s);
    this.redrawAll();
    this.updateButtons();
  }

  private redo(): void {
    const s = this.redoStack.pop();
    if (!s) return;
    this.strokes.push(s);
    this.redrawAll();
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
      // A manual resize opts out of viewport auto-fit for the rest of the
      // box's life, so the maximize logic won't fight the user's drag.
      this.stopAutoFit();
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
    const rect = this.overlay.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top;
    left = Math.min(left, this.win.innerWidth - rect.width - 4);
    top = Math.min(top, this.win.innerHeight - rect.height - 4);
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
    this.removeViewportListeners();
    this.backdrop.remove();
    this.overlay.remove();
    this.opts.onClose();
  }
}
