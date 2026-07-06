// Renders handwriting strokes with perfect-freehand and rasterizes a stroke
// stack to a base64 PNG for OCR. Keeps all canvas/perfect-freehand concerns
// out of main.ts and the ink-box UI code.

import { getStroke } from "perfect-freehand";
import type { Stroke } from "./types";

/** Tuned for pen-style handwriting; pressure is supplied per point already. */
const STROKE_OPTIONS = {
  size: 6,
  thinning: 0.6,
  smoothing: 0.5,
  streamline: 0.5,
  simulatePressure: false,
  last: true,
};

/** Default supersampling factor applied to the rasterized PNG for OCR clarity. */
const DEFAULT_SCALE = 2;

/**
 * Renders one stroke as filled black ink onto `ctx`, in the context's
 * current (logical/CSS-pixel) coordinate space. Does not clear the canvas
 * or paint a background — the caller owns that.
 */
export function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  if (stroke.length === 0) return;

  const points: number[][] = stroke.map((p) => [p.x, p.y, p.pressure]);
  const outline = getStroke(points, STROKE_OPTIONS);
  const first = outline[0];
  if (outline.length < 2 || first === undefined) return;

  const path = new Path2D();
  path.moveTo(first[0] as number, first[1] as number);
  for (let i = 1; i < outline.length; i++) {
    const point = outline[i];
    if (point === undefined) continue;
    path.lineTo(point[0] as number, point[1] as number);
  }
  path.closePath();

  ctx.fillStyle = "#000000";
  ctx.fill(path);
}

/**
 * Rasterizes a full stroke stack to a base64-encoded PNG (no data URI
 * prefix), suitable for sending to a vision model for transcription.
 *
 * `width`/`height` are logical pixels (the ink box's on-screen content
 * size); `scale` supersamples the offscreen canvas for sharper OCR input.
 */
export function renderStrokesToPngBase64(
  strokes: Stroke[],
  width: number,
  height: number,
  scale: number = DEFAULT_SCALE
): string {
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;

  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("Failed to acquire 2D canvas context");

  ctx.scale(scale, scale);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  for (const stroke of strokes) {
    drawStroke(ctx, stroke);
  }

  const dataUrl = canvas.toDataURL("image/png");
  return dataUrl.replace(/^data:image\/png;base64,/, "");
}
