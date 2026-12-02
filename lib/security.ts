// Small, dependency-free security helpers. Each one is unit-tested in tests/security.test.ts.
import { createHash, timingSafeEqual } from "node:crypto";

// ---------------------------------------------------------------- config
export const MAX_AUDIO_BYTES = (Number(process.env.MAX_AUDIO_MB) || 15) * 1024 * 1024;
export const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_PER_MINUTE) || 5;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_OUTPUT_CHARS = 200_000; // hard stop for runaway / abusive model output

// ---------------------------------------------------------------- 1. access control
export type AccessResult = { ok: true } | { ok: false; status: number; message: string };

/** SHA-256 both sides so timingSafeEqual always gets equal-length buffers (no timing leak). */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Checks the shared access key sent in the `x-access-key` header.
 * - Key configured     -> must match.
 * - Key NOT configured -> allowed in development (convenience), refused in production (fail closed).
 */
export function checkAccess(provided: string | null, expected: string | undefined, nodeEnv: string | undefined): AccessResult {
  if (!expected) {
    if (nodeEnv === "production") {
      return { ok: false, status: 503, message: "Service is not configured." };
    }
    return { ok: true };
  }
  if (!provided || !safeEqual(provided, expected)) {
    return { ok: false, status: 401, message: "Unauthorized." };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- 2. rate limiting
/** Fixed-window limiter, in memory. Fine for one server; use Redis/Upstash when running several. */
export function createRateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return {
    check(key: string, now: number = Date.now()): { allowed: boolean; retryAfterSec: number } {
      // opportunistic cleanup so the map cannot grow forever
      if (hits.size > 5000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterSec: 0 };
      }
      entry.count += 1;
      if (entry.count > max) return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

/** Behind a proxy the first x-forwarded-for hop is the client. Only trust this behind YOUR proxy. */
export function clientKey(headers: { get(name: string): string | null }): string {
  const fwd = headers.get("x-forwarded-for");
  return (fwd ? fwd.split(",")[0].trim() : headers.get("x-real-ip")) || "unknown";
}

// ---------------------------------------------------------------- 3. upload validation
const startsWith = (b: Uint8Array, sig: number[], offset = 0) => sig.every((v, i) => b[offset + i] === v);
const ascii = (b: Uint8Array, s: string, offset = 0) => startsWith(b, [...s].map((c) => c.charCodeAt(0)), offset);

/**
 * Identify the audio format from the file's first bytes ("magic bytes").
 * The browser-supplied Content-Type is attacker-controlled, so we never trust it.
 * Returns the MIME type we will send to Gemini, or null when it is not a supported audio file.
 */
export function sniffAudioType(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  if (ascii(b, "RIFF") && ascii(b, "WAVE", 8)) return "audio/wav";
  if (ascii(b, "ID3")) return "audio/mp3"; // MP3 with an ID3 tag
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) {
    // 11-bit frame sync. Layer bits 00 mean ADTS AAC; otherwise it is an MPEG (MP3) frame.
    return (b[1] & 0x06) === 0 ? "audio/aac" : "audio/mp3";
  }
  if (ascii(b, "fLaC")) return "audio/flac";
  if (ascii(b, "OggS")) return "audio/ogg";
  if (ascii(b, "FORM") && ascii(b, "AIFF", 8)) return "audio/aiff";
  if (ascii(b, "ftyp", 4)) return "audio/mp4"; // m4a
  if (startsWith(b, [0x1a, 0x45, 0xdf, 0xa3])) return "audio/webm"; // browser recordings
  return null;
}

export type UploadCheck = { ok: true; mimeType: string } | { ok: false; status: number; message: string };

export function validateUpload(size: number, head: Uint8Array, maxBytes: number = MAX_AUDIO_BYTES): UploadCheck {
  if (size <= 0) return { ok: false, status: 400, message: "The uploaded file is empty." };
  if (size > maxBytes) {
    return { ok: false, status: 413, message: `File too large. Maximum is ${Math.floor(maxBytes / 1024 / 1024)} MB.` };
  }
  const mimeType = sniffAudioType(head);
  if (!mimeType) {
    return { ok: false, status: 415, message: "Unsupported file. Please upload MP3, WAV, FLAC, OGG, AAC, AIFF, M4A or WEBM audio." };
  }
  return { ok: true, mimeType };
}

// ---------------------------------------------------------------- 4. parameter validation
/** Returns a number in [0, 1], the default when absent, or null when present but invalid. */
export function parseTemperature(raw: FormDataEntryValue | null, fallback = 0.2): number | null {
  if (raw === null || raw === "") return fallback;
  if (typeof raw !== "string" || !/^\d+(\.\d+)?$/.test(raw.trim())) return null;
  const n = Number(raw);
  return n >= 0 && n <= 1 ? n : null;
}
