# TranscriptionGemini

Upload or record audio and get a diarized (speaker-labelled) transcript plus a short summary, powered by Google Gemini.
Built with Next.js 15, React 19 and TypeScript. Designed with security in mind: see [SECURITY.md](SECURITY.md).

## Features
- Upload audio (MP3, WAV, FLAC, OGG, AAC, AIFF, M4A, WEBM) or record from the microphone
- Speaker diarization with role guessing (Judge, Counsel, Witness, ...), timestamps, and `[word?]` for low-confidence words
- Click a timestamp to jump the audio; edit the transcript and summary in place; download both as text
- Two server-side modes: **Legal proceedings** and **Meeting**

## Run it

```bash
npm install
cp .env.example .env.local      # Windows: copy .env.example .env.local
# edit .env.local: set GOOGLE_API_KEY and APP_ACCESS_KEY
npm run dev                     # http://localhost:3000
```

Enter the same `APP_ACCESS_KEY` in the "Access key" box in the UI.

| Command | What it does |
|---|---|
| `npm run dev` | development server |
| `npm test` | 37 unit tests (security helpers and the output parser) |
| `npm run typecheck` | TypeScript check |
| `npm run build` | production build (also runs lint) |

## Configuration (`.env.local`)
| Variable | Required | Meaning |
|---|---|---|
| `GOOGLE_API_KEY` | yes | Gemini API key |
| `APP_ACCESS_KEY` | **yes in production** | shared key the browser sends as `x-access-key`; the API refuses to run in production without it |
| `GEMINI_MODEL` | no | default `gemini-3.5-flash-lite` (fast); `gemini-3.5-flash` is more accurate but slower |
| `GEMINI_FALLBACK_MODEL` | no | used once if the main model is overloaded (503), rate limited (429) or retired (404); default `gemini-3.5-flash` |
| `GEMINI_THINKING_LEVEL` | no | `minimal` (default), `low`, `medium`, `high`, or `default` to leave the model's own setting |
| `MAX_AUDIO_MB` | no | upload limit, default 15 |
| `RATE_LIMIT_PER_MINUTE` | no | per-client limit, default 5 |

## How a request flows
```
browser --(audio + preset id + x-access-key)--> /api/transcribe
  1. access key check (constant-time, fails closed in production)
  2. rate limit per client
  3. size check from headers, then parse + validate every field
  4. magic-byte sniffing of the file (the browser's MIME type is not trusted)
  5. Gemini call with a SERVER-SIDE prompt + anti-injection rules
  6. stream back with an output size cap  --> client parser validates the reply format
```

## Project layout
```
app/api/transcribe/route.ts   the hardened API endpoint
app/page.tsx                  UI
lib/security.ts               access check, rate limiter, file sniffing, input validation
lib/prompts.ts                server-owned prompts and presets
lib/parser.ts                 validates and sanitises the model's reply
tests/                        vitest unit tests
```

Prototype notes: it processes one file per request (inline upload, so large files are limited) and the rate limiter is in-memory (single instance).
Do not upload confidential recordings to a third-party model unless your data-handling policy allows it.
