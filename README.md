# Handwriting OCR for Obsidian

Lay a resizable ink box onto any note, handwrite into it (Apple Pencil on iPad, mouse on desktop), then **commit**: the box is rasterized to PNG, sent to the Anthropic API for transcription, and **destructively replaced** with native Markdown at the box's location.

Strokes are not persisted — there is no custom code block, no embedded file format, no stroke serialization. The box is a transient overlay; once transcription lands, the ink is gone and Markdown takes its place.

## Install (development)

```bash
npm install
npm run dev      # esbuild watch — rebuilds main.js on save
# or
npm run build    # typecheck + minified production bundle
```

Then load the unpacked plugin into a test vault:

1. Copy or symlink `main.js`, `manifest.json`, and `styles.css` into
   `<YourVault>/.obsidian/plugins/handwriting-ocr/`.
2. In Obsidian: **Settings → Community plugins → Enable** "Handwriting OCR".
3. Open the plugin's settings and paste your **Anthropic API key**.

> Tip: for a fast iteration loop, point the build output at the vault's plugin
> folder (or symlink it) and install pjeby's **Hot-Reload** plugin so `main.js`
> changes reload automatically. Editing `manifest.json` still requires an app
> restart.

## Usage

1. Place the cursor where you want the transcription to land.
2. Run the command **"Insert handwriting box at cursor"** (command palette or a
   hotkey you assign).
3. Draw. Use **undo / redo**, the resize handle, or **✕** to discard.
4. Hit **Transcribe** — the strokes are sent to the model and replaced in place
   with Markdown.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Anthropic API key | — | Stored **plaintext** in `data.json` (same posture as every other API-key Obsidian plugin). Masked on screen. |
| Model | `claude-sonnet-5` | Any vision-capable Anthropic model; swappable. |
| Max output tokens | `4096` | Upper bound on transcription length. |
| Transcription prompt | see settings | Instruction sent with the image; edit to handle math, lists, etc. |

## Architecture

- `src/box-widget.ts` — the transient overlay: raw `<canvas>`, pointer capture,
  stroke stack, undo/redo, resize, modal backdrop.
- `src/strokes.ts` — `perfect-freehand` geometry; offscreen white-bg/black-ink
  raster → base64 PNG.
- `src/api.ts` — `requestUrl()` → `POST /v1/messages` (bypasses CORS; no proxy),
  with refusal/error handling.
- `src/settings.ts` — settings tab.
- `src/main.ts` — command registration, cursor→pixel anchoring, commit → editor
  insertion.

## Platform notes

Built desktop-first with the pointer-events layer written pen-aware from the
start, so it carries over to iPad:

- `pointerType === "touch"` is ignored (palm/finger rejection); pen pressure is
  read directly, mouse gets a constant `0.5`.
- `touch-action: none` on the canvas stops Safari/CodeMirror from turning a
  stroke into a scroll or pinch.
- `isDesktopOnly: false`; no Node/Electron APIs on any reachable path.

Desktop is fully exercised with a mouse. Pen-specific behavior (palm rejection,
pressure tapering) can only be validated on an actual iPad.
