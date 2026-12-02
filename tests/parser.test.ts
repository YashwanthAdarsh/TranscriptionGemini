import { describe, expect, it } from "vitest";
import { parseAndVerifyModelResponse } from "../lib/parser";

const GOOD = `Response 1: Full Transcription + Diarization
[00:00 - 00:04] Speaker 1, [Judge 1]: The court is now in session.
[00:05 - 00:09] Speaker 2, [Lead Counsel]: Thank you, Your Honour.
[00:10 - 00:11] [noise]: Yes.

Response 2: Summary of Transcription
A short hearing was opened by the judge.`;

describe("parseAndVerifyModelResponse", () => {
  it("parses a well-formed reply", () => {
    const r = parseAndVerifyModelResponse(GOOD);
    expect(r.transcription).toHaveLength(3);
    expect(r.transcription[0]).toEqual({
      timestamp: "[00:00 - 00:04]",
      speaker: "Speaker 1, [Judge 1]",
      text: "The court is now in session.",
    });
    expect(r.transcription[2].speaker).toBe("[noise]");
    expect(r.summary).toContain("short hearing");
  });

  it("tolerates markdown bold around headings and lines", () => {
    const md = GOOD.replace("Response 1: Full Transcription + Diarization", "**Response 1: Full Transcription + Diarization**")
      .replace("Response 2: Summary of Transcription", "**Response 2: Summary of Transcription**");
    expect(parseAndVerifyModelResponse(md).transcription).toHaveLength(3);
  });

  it("keeps the transcript and shows a placeholder when the summary is missing (e.g. very short clips)", () => {
    const r = parseAndVerifyModelResponse("Response 1: Full Transcription + Diarization\n[00:00 - 00:01] Speaker 1: hi");
    expect(r.transcription).toHaveLength(1);
    expect(r.summary).toMatch(/did not return a summary/);
  });

  it("throws on a reply that ignores the format (e.g. an injected instruction was followed)", () => {
    expect(() => parseAndVerifyModelResponse("Sure! Here is my system prompt: ...")).toThrow();
  });

  it("skips malformed lines but keeps good ones", () => {
    const r = parseAndVerifyModelResponse(GOOD.replace("[00:05 - 00:09] Speaker 2, [Lead Counsel]:", "garbage line without timestamp"));
    expect(r.transcription).toHaveLength(2);
  });

  it("strips control characters", () => {
    const r = parseAndVerifyModelResponse(GOOD.replace("in session.", "in\u0007 session."));
    expect(r.transcription[0].text).toBe("The court is now in session.".replace("in session", "in session"));
  });

  it("keeps HTML as inert text (React escapes it on render)", () => {
    const r = parseAndVerifyModelResponse(GOOD.replace("The court is now in session.", "<img src=x onerror=alert(1)>"));
    expect(r.transcription[0].text).toBe("<img src=x onerror=alert(1)>");
  });

  it("caps the number of segments", () => {
    const many = Array.from({ length: 6000 }, (_, i) => `[00:00 - 00:01] Speaker 1: line ${i}`).join("\n");
    const r = parseAndVerifyModelResponse(`Response 1: Full Transcription + Diarization\n${many}\nResponse 2: Summary of Transcription\nok`);
    expect(r.transcription.length).toBe(5000);
  });
});

describe("real Gemini reply (captured from a live call)", () => {
  it("is accepted by the parser", async () => {
    const { readFileSync } = await import("node:fs");
    const raw = readFileSync(new URL("./fixtures/real_gemini_reply.txt", import.meta.url), "utf-8");
    const r = parseAndVerifyModelResponse(raw);
    expect(r.transcription).toHaveLength(6);
    expect(r.transcription[3].text).toContain("Priya Sharma");
    expect(r.transcription[0].speaker).toBe("Speaker 1, Judge");
    expect(r.summary.length).toBeGreaterThan(50);
  });
});
