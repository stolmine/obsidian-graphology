// Sends a rasterized handwriting PNG to the Anthropic Messages API and
// returns the transcribed Markdown. Uses Obsidian's requestUrl() instead of
// fetch so it bypasses CORS and works on iPad.

import { requestUrl } from "obsidian";
import type { HandwritingOcrSettings } from "./types";

const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";

export class ApiError extends Error {}

export async function transcribe(
  pngBase64: string,
  settings: HandwritingOcrSettings
): Promise<string> {
  if (!settings.apiKey || !settings.apiKey.trim()) {
    throw new ApiError(
      "Anthropic API key is not set. Please set your API key in the plugin settings."
    );
  }

  const requestBody = {
    model: settings.model,
    max_tokens: settings.maxTokens,
    thinking: { type: "disabled" },
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: pngBase64,
            },
          },
          { type: "text", text: settings.prompt },
        ],
      },
    ],
  };

  let res: Awaited<ReturnType<typeof requestUrl>>;
  try {
    res = await requestUrl({
      url: ANTHROPIC_MESSAGES_URL,
      method: "POST",
      contentType: "application/json",
      headers: {
        "x-api-key": settings.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify(requestBody),
      throw: false,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new ApiError(`Network error contacting Anthropic: ${message}`);
  }

  if (res.status >= 400) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const errorJson = res.json as any;
    const message =
      errorJson?.error?.message ?? res.text ?? `HTTP ${res.status}`;
    throw new ApiError(`Anthropic API error (${res.status}): ${message}`);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = res.json as any;

  if (data.stop_reason === "refusal") {
    throw new ApiError("The model declined to transcribe this image.");
  }

  const blocks: unknown[] = Array.isArray(data.content) ? data.content : [];
  let transcript = "";
  for (const block of blocks) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      transcript += (block as { text: string }).text;
    }
  }

  const trimmed = transcript.trim();
  if (!trimmed) {
    throw new ApiError(
      "The model returned no text — the image may be blank or illegible."
    );
  }

  return trimmed;
}
