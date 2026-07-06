import { Editor, EditorPosition, Notice, Plugin } from "obsidian";
import {
  DEFAULT_SETTINGS,
  HandwritingOcrPluginLike,
  HandwritingOcrSettings,
} from "./types";
import { HandwritingOcrSettingTab } from "./settings";
import { InkBox } from "./box-widget";

/** Minimal shape of the CM6 EditorView we reach through `editor.cm`. */
interface CmLike {
  dom: HTMLElement;
  coordsAtPos(offset: number): { left: number; top: number; bottom: number } | null;
}

export default class HandwritingOcrPlugin
  extends Plugin
  implements HandwritingOcrPluginLike
{
  settings!: HandwritingOcrSettings;
  private activeBox: InkBox | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new HandwritingOcrSettingTab(this.app, this));

    this.addCommand({
      id: "insert-ink-box",
      name: "Insert handwriting box at cursor",
      editorCallback: (editor: Editor) => this.spawnBox(editor),
    });
  }

  onunload(): void {
    this.activeBox?.destroy();
    this.activeBox = null;
  }

  private spawnBox(editor: Editor): void {
    if (this.activeBox) return; // one box at a time

    if (!this.settings.apiKey.trim()) {
      new Notice("Handwriting OCR: set your Anthropic API key in the plugin settings first.", 6000);
      return;
    }

    // Capture the insertion point at spawn. The box is modal (pointer-captured,
    // backed by an event-swallowing backdrop), so the document cannot be edited
    // underneath and this position stays valid until commit. If the box ever
    // becomes non-modal, switch to a placeholder-token strategy instead.
    const spawnPos = editor.getCursor();

    const cm = (editor as unknown as { cm?: CmLike }).cm;
    const doc = cm?.dom?.ownerDocument ?? document;
    const win = doc.defaultView ?? window;

    let left = win.innerWidth / 2 - 210;
    let top = win.innerHeight / 2 - 120;
    let editorRect = new DOMRect(0, 0, win.innerWidth, win.innerHeight);

    if (cm && typeof cm.coordsAtPos === "function" && cm.dom) {
      editorRect = cm.dom.getBoundingClientRect();
      const coords = cm.coordsAtPos(editor.posToOffset(spawnPos));
      if (coords) {
        left = coords.left;
        top = coords.bottom + 4;
      } else {
        left = editorRect.left + 24;
        top = editorRect.top + 24;
      }
    }

    this.activeBox = new InkBox({
      doc,
      editorRect,
      left,
      top,
      settings: this.settings,
      onCommit: (markdown) => this.insertMarkdown(editor, spawnPos, markdown),
      onClose: () => {
        this.activeBox = null;
        editor.focus();
      },
    });
  }

  private insertMarkdown(editor: Editor, spawnPos: EditorPosition, markdown: string): void {
    editor.replaceRange(markdown, spawnPos);
    // Place the cursor at the end of the inserted text.
    const endOffset = editor.posToOffset(spawnPos) + markdown.length;
    editor.setCursor(editor.offsetToPos(endOffset));
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
