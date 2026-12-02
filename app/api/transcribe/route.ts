import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { buildSystemInstruction, DEFAULT_PRESET, isPresetId } from "@/lib/prompts";
import {
  MAX_AUDIO_BYTES,
  MAX_OUTPUT_CHARS,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  checkAccess,
  clientKey,
  createRateLimiter,
  parseTemperature,
  validateUpload,
} from "@/lib/security";

export const runtime = "nodejs";
export const maxDuration = 300;

// Pinned on purpose (not "-latest") so behaviour doesn't change under us. Override with GEMINI_MODEL.
// gemini-2.5-flash is no longer offered to new API keys, hence this default.
// Default is the lite model: measured on 134s of audio it finished in ~7-12s (5-9% of the audio length)
// versus ~72s (53%) for gemini-3.5-flash, which spends most of that time on hidden reasoning.
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
// Used once if the main model is overloaded (503), rate limited (429) or retired (404).
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash";
const limiter = createRateLimiter(RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);

/** Every error is JSON; never include stack traces, provider messages or internals. */
function fail(status: number, message: string, requestId: string, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify({ error: message, requestId }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
  });
}

export async function POST(req: NextRequest) {
  const requestId = randomUUID().slice(0, 8);
  const started = Date.now();

  try {
    // 1. Who is calling? (fails closed in production if no key is configured)
    const access = checkAccess(req.headers.get("x-access-key"), process.env.APP_ACCESS_KEY, process.env.NODE_ENV);
    if (!access.ok) return fail(access.status, access.message, requestId);

    // 2. How often? (checked BEFORE reading the body so abusers cost us almost nothing)
    const rate = limiter.check(clientKey(req.headers));
    if (!rate.allowed) {
      return fail(429, "Too many requests. Please wait and try again.", requestId, {
        "Retry-After": String(rate.retryAfterSec),
      });
    }

    // 3. Cheap size check from the header before buffering anything (the real check is below).
    const declared = Number(req.headers.get("content-length") || 0);
    if (declared > MAX_AUDIO_BYTES + 64 * 1024) return fail(413, "File too large.", requestId);

    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      console.error(`[${requestId}] GOOGLE_API_KEY is not set`);
      return fail(500, "Service is not configured.", requestId);
    }

    // 4. Parse and validate every input. Anything unexpected is rejected, not "fixed".
    const form = await req.formData();
    const file = form.get("audioFile");
    if (!(file instanceof File)) return fail(400, "No audio file uploaded.", requestId);

    const temperature = parseTemperature(form.get("temperature"));
    if (temperature === null) return fail(400, "Invalid temperature (use a number from 0 to 1).", requestId);

    const presetRaw = form.get("preset") ?? DEFAULT_PRESET;
    if (!isPresetId(presetRaw)) return fail(400, "Unknown preset.", requestId);

    const buffer = Buffer.from(await file.arrayBuffer());
    const upload = validateUpload(buffer.byteLength, buffer.subarray(0, 16));
    if (!upload.ok) return fail(upload.status, upload.message, requestId);

    // 5. Call the model with a SERVER-SIDE prompt. The client can only pick a preset id.
    const genAI = new GoogleGenerativeAI(apiKey);
    const parts = [
      { inlineData: { data: buffer.toString("base64"), mimeType: upload.mimeType } }, // sniffed type, not the client's
      { text: "Process the audio according to your instructions. Your reply MUST contain both sections: \"Response 1: Full Transcription + Diarization\" and \"Response 2: Summary of Transcription\"." },
    ];
    // Transcription doesn't need "thinking"; it only adds seconds of hidden reasoning before the first
    // word. thinkingConfig isn't in the SDK's types yet, but it is forwarded to the API as-is.
    // Set GEMINI_THINKING_LEVEL=default to turn this off, or low/medium/high to think more.
    const thinkingLevel = process.env.GEMINI_THINKING_LEVEL || "minimal";
    const startWith = (modelName: string, withThinkingConfig: boolean) =>
      genAI
        .getGenerativeModel({
          model: modelName,
          systemInstruction: buildSystemInstruction(presetRaw),
          generationConfig: {
            temperature,
            maxOutputTokens: 32768,
            ...(withThinkingConfig && thinkingLevel !== "default" ? { thinkingConfig: { thinkingLevel } } : {}),
          } as Record<string, unknown>,
        })
        .generateContentStream(parts);

    let result;
    try {
      result = await startWith(MODEL, true);
    } catch (err) {
      // Google's SDK puts the HTTP status on the error. Only retry on "try something else" errors.
      const status = (err as { status?: number }).status;
      if (FALLBACK_MODEL && FALLBACK_MODEL !== MODEL && (status === 503 || status === 429 || status === 404)) {
        console.warn(`[${requestId}] ${MODEL} failed with ${status}; falling back to ${FALLBACK_MODEL}`);
        result = await startWith(FALLBACK_MODEL, false);
      } else {
        throw err;
      }
    }

    console.log(`[${requestId}] start preset=${presetRaw} bytes=${buffer.byteLength} type=${upload.mimeType}`);

    // 6. Stream back, but cap the total size so runaway output cannot flood the client.
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        let sent = 0;
        let tail = "";
        try {
          for await (const chunk of result.stream) {
            const text = chunk.text();
            sent += text.length;
            tail = (tail + text).slice(-4000);
            if (sent > MAX_OUTPUT_CHARS) break;
            controller.enqueue(encoder.encode(text));
          }
          controller.close();
          if (!/Response\s*2/i.test(tail)) console.warn(`[${requestId}] model reply has no "Response 2" section`);
          console.log(`[${requestId}] done chars=${sent} ms=${Date.now() - started}`);
        } catch (err) {
          console.error(`[${requestId}] stream error:`, err instanceof Error ? err.message : "unknown");
          controller.error(new Error("Stream failed."));
        }
      },
    });

    return new Response(stream, {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Request-Id": requestId },
    });
  } catch (err) {
    // Full detail goes to the server log only; the client gets a generic message and an id to quote.
    console.error(`[${requestId}] unhandled error:`, err instanceof Error ? err.message : err);
    return fail(500, "Transcription failed. Please try again.", requestId);
  }
}
