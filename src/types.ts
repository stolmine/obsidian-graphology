// Shared contract for the Handwriting OCR plugin. Every module imports its
// types from here so the leaf modules (strokes, api, settings) stay decoupled
// from main.ts and from each other.

/** A single captured pointer sample. `pressure` is 0..1; mouse uses a constant. */
export interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
}

/** One continuous stroke = the samples between pointerdown and pointerup. */
export type Stroke = StrokePoint[];

export interface HandwritingOcrSettings {
  /** Anthropic API key. Stored plaintext in this vault's data.json. */
  apiKey: string;
  /** Vision-capable model string, swappable. */
  model: string;
  /** Upper bound on transcription length. */
  maxTokens: number;
  /** Instruction sent alongside the image. */
  prompt: string;
}

export const DEFAULT_SETTINGS: HandwritingOcrSettings = {
  apiKey: "",
  model: "claude-sonnet-5",
  maxTokens: 4096,
  prompt:
    "Transcribe the handwriting in this image into clean, Obsidian-flavored Markdown. " +
    "Return ONLY the Markdown — no preamble, no explanation, no surrounding code fences. " +
    "Preserve the writer's structure: line breaks, bullet and numbered lists, headings, " +
    "checkboxes, and inline/block math (use $...$ and $$...$$). If the image is blank or " +
    "illegible, return an empty response.",
};

/**
 * Minimal surface a PluginSettingTab needs from the plugin, so settings.ts
 * doesn't have to import main.ts (avoids a value-level import cycle).
 */
export interface HandwritingOcrPluginLike {
  settings: HandwritingOcrSettings;
  saveSettings(): Promise<void>;
}
