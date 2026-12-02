import type { ProcessedAudioData, TranscriptionSegment } from "./types";

// Limits so a misbehaving (or manipulated) model reply cannot freeze the browser.
const MAX_SEGMENTS = 5000;
const MAX_FIELD_CHARS = 5000;
const MAX_SUMMARY_CHARS = 20000;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const clean = (s: string, max: number) => s.replace(CONTROL_CHARS, "").trim().slice(0, max);

/**
 * Parses the model's text reply into a structured object.
 * The model output is UNTRUSTED: we only accept the exact line format, strip control characters,
 * cap sizes, and throw if the shape is wrong. The UI renders everything as plain text (React
 * escapes it), never as HTML.
 */
export function parseAndVerifyModelResponse(rawText: string): ProcessedAudioData {
  // Tolerate markdown the model sometimes adds around headings, e.g. "**Response 2: ...**".
  const summaryMatch = rawText.match(/Response\s*2\s*[:\-–]?\s*(?:Summary(?:\s+of\s+(?:the\s+)?Transcription)?)?[*:\s]*([\s\S]*)/i);
  // The model sometimes skips the headings/summary (e.g. for very short clips). Don't fail the whole
  // result for that: keep the transcript and show a note instead of a summary.
  const summary = summaryMatch
    ? clean(summaryMatch[1], MAX_SUMMARY_CHARS)
    : "";

  // Transcript = everything before the "Response 2" heading, minus the "Response 1" heading itself.
  const beforeSummary = rawText.split(/\**\s*Response\s*2\b/i)[0];
  const transcriptionBlock = beforeSummary
    .replace(/^[\s\S]*?Response\s*1\s*:\s*Full Transcription \+ Diarization[*\s]*/i, "")
    .trim();
  if (!transcriptionBlock) {
    throw new Error("Could not find the 'Full Transcription + Diarization' block in the output.");
  }

  const lines = transcriptionBlock
    .split("\n")
    .map((l) => l.replace(/\*\*/g, "").trim())
    .filter(Boolean);

  // Group 1: timestamp "[mm:ss - mm:ss]"; Group 2: speaker ("Speaker 1, [Judge 1]" / "[noise]"); Group 3: text
  const lineRegex = /^(\[\d{1,3}:\d{2}(?:\s*-\s*\d{1,3}:\d{2})?\])\s(.*?):\s(.*)$/;
  const transcription: TranscriptionSegment[] = [];

  for (const line of lines) {
    if (transcription.length >= MAX_SEGMENTS) break;
    const match = line.match(lineRegex);
    if (match) {
      transcription.push({
        timestamp: clean(match[1], 40),
        speaker: clean(match[2], 200),
        text: clean(match[3], MAX_FIELD_CHARS),
      });
    } else {
      console.warn("Skipping malformed transcription line.");
    }
  }

  if (transcription.length === 0 && lines.length > 0) {
    throw new Error("Found transcription lines but could not parse any of them. The model's output format may have deviated from the prompt's instructions.");
  }

  return { summary: summary || "(The model did not return a summary for this audio.)", transcription };
}
