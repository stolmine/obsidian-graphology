# Obsidian Handwriting → Markdown Plugin — Build Spec

A plugin that lays a resizable ink box onto any Obsidian page. The user handwrites into it (Apple Pencil on iPad, mouse for desktop prototyping), then commits: the box is rasterized to PNG, sent to the Anthropic API for transcription, and **destructively replaced** with native Markdown at the box's location.

Prototype target: macOS with mouse input. Pointer events unify mouse/pen/touch, so the full capture → commit → API → replace loop is built and tested on desktop and carries over to Pencil unchanged. Only pen-specific behavior (palm rejection, pressure tapering) can't be validated on desktop; write the capture layer pressure-aware and feed mouse a constant fake pressure.

## Core decision: destructive commit

Strokes are **not persisted**. Once transcription lands, the ink is gone and Markdown takes its place. This means:

- No custom code block, no embedded file format, no stroke serialization.
- The box is a **transient overlay/widget**, not a durable document element. Nothing needs to survive note-close or re-render.
- Architecture is meaningfully simpler than a non-destructive version.

## Behavior spec

The box appears at the cursor (or on a command). While **active** it:

- Captures all pointer input inside its bounds — cannot be accidentally tapped out of. Use `setPointerCapture` plus an active-state overlay that swallows stray events; suppress the editor's scroll/gesture passthrough underneath on iPad.
- Is resizable via a drag handle.
- Presents buttons: **undo**, **redo**, **cancel/close (X)**, **commit**.

Buttons:

- **Undo/redo** — stroke-stack push/pop. Trivial.
- **X** — discard box, no API call, restore editor.
- **Commit** — rasterize → API → replace box with returned Markdown, then remove the overlay.

## Capture layer

- Raw `<canvas>` with `pointerdown` / `pointermove` / `pointerup`.
- `perfect-freehand` for stroke geometry (the lib under both tldraw and Excalidraw — far lighter than pulling in tldraw for one box).
- Use coalesced pointer events (`getCoalescedEvents`) for smooth high-frequency capture.
- Pressure-aware from the start: read `event.pressure`; when `pointerType === 'mouse'` substitute a constant (e.g. `0.5`). On iPad, filter to `pointerType === 'pen'` so palm/finger contact is ignored.

## Commit → API path

1. Render the stroke stack to an **offscreen canvas** sized to the box (white background, black ink — clean contrast helps transcription).
2. `canvas.toDataURL('image/png')` → strip the prefix → base64.
3. POST to `https://api.anthropic.com/v1/messages` via Obsidian's **`requestUrl()`** — it runs in the main process and bypasses CORS, so no proxy is needed.
4. Message: one image block (the PNG) + a text instruction to transcribe the handwriting into clean Obsidian-flavored Markdown and return only the Markdown, no preamble.
5. Insert the returned text at the box's editor position; remove the overlay.

### API details

- Endpoint: `POST https://api.anthropic.com/v1/messages`
- Headers: `x-api-key`, `anthropic-version: 2023-06-01`, `content-type: application/json`
- Model: default to a current vision-capable Sonnet for cost/quality on OCR; expose the model string in settings so it's swappable.
- Image block shape: `{ type: "image", source: { type: "base64", media_type: "image/png", data: <base64> } }`
- Prompt the model to emit **only** Markdown (no fences, no "Here is the transcription"). Consider handling multi-line, lists, and math if you write those.

### Key storage

User supplies their own API key in plugin settings, stored plaintext in `data.json` — the same posture as every other API-key Obsidian plugin. Note this in the settings UI.

## Suggested file structure

```
manifest.json
main.ts            # plugin entry: command to spawn box, settings tab
box-widget.ts      # overlay: canvas, pointer capture, resize, buttons, stroke stack
strokes.ts         # perfect-freehand wrapper, offscreen render → PNG/base64
api.ts             # requestUrl call, prompt, response → markdown string
settings.ts        # api key, model string
esbuild.config.mjs
```

## Build order (desktop-first)

1. Scaffold plugin (manifest, `main.ts`, esbuild, load into a test vault).
2. Command that spawns the box overlay at cursor; X to dismiss.
3. Canvas + pointer capture + `perfect-freehand` rendering; verify mouse strokes draw and the box can't be tapped out of.
4. Undo/redo stack; resize handle.
5. Offscreen rasterize → PNG → base64; log/preview the image to confirm fidelity.
6. `requestUrl` → Anthropic → parse Markdown out of the response.
7. Wire commit: replace box with inserted Markdown at position.
8. Settings tab (key + model).
9. Switch to iPad: add `pointerType === 'pen'` filter and real pressure; test palm rejection and gesture suppression.

## Known-fiddly bits

- iPad pen-vs-finger disambiguation and palm rejection — the main source of jank; isolate it behind the `pointerType` filter so desktop stays clean.
- Suppressing the editor's native scroll/pinch while the box is active on touch.
- Getting the box's editor position to survive the commit insertion (capture the position at spawn, not at commit).
