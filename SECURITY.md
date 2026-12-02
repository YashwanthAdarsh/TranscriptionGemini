# Security notes

This is a prototype that sends audio to a third-party LLM, so I threat-modelled it. This file lists what I considered,
what I did about it, and what is still open.

## Threat model

| # | Threat | Before | Mitigation now | Where |
|---|---|---|---|---|
| 1 | **Prompt override.** An attacker replaces the system prompt to misuse the model or leak its configuration. | Client sent the whole system prompt (`systemInstructions`) and the server used it. | The client may only send a preset **id**. Prompts live on the server. Unknown ids are rejected with 400. | `lib/prompts.ts`, `route.ts` |
| 2 | **Prompt injection through the audio** ("ignore your instructions..."). | No defence. | Every prompt gets security rules appended that treat audio as untrusted data. The reply must match a strict line format, otherwise it is rejected. | `lib/prompts.ts`, `lib/parser.ts` |
| 3 | **Quota / cost abuse.** Anyone could call the endpoint repeatedly. | No auth, no limits. | Shared access key (constant-time compare, fails closed in production). Per-client rate limit applied before the body is read. | `lib/security.ts` |
| 4 | **Resource exhaustion** with huge files or bad parameters. | Whole file buffered, `temperature` unvalidated (could become `NaN`). | Size cap (15 MB), header pre-check, strict `temperature` parsing, output cap on the streamed reply. | `route.ts`, `lib/security.ts` |
| 5 | **File-type spoofing** (script or executable renamed to `.mp3`, or a lying `Content-Type`). | Trusted the browser MIME type and forwarded it to the model. | File format is detected from the first bytes (magic bytes); the detected type is what gets sent on. | `sniffAudioType()` |
| 6 | **Information leakage in errors.** | Raw provider messages and error details were returned to the client. | Generic message plus a request id; details are logged on the server only. | `route.ts` |
| 7 | **Unsafe handling of model output** (XSS, huge output). | Parsed with a loose regex. | Control characters stripped, field and segment counts capped, shape verified. Output is rendered as text by React (no `dangerouslySetInnerHTML`). | `lib/parser.ts` |
| 8 | **Clickjacking, MIME sniffing, referrer leaks.** | No headers. | `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`; `X-Powered-By` removed. | `next.config.ts` |
| 9 | **Secret exposure.** | A Gemini key flagged as leaked was in use. | `.env*` gitignored (template `.env.example` is committed), no keys in code, key only read on the server. **Rotate any key that has ever been shared or committed.** | `.gitignore` |

## Verified by tests
`npm test` runs 36 unit tests covering the access check, rate limiter, file sniffing (including an `.exe` and HTML
disguised as audio), upload validation, temperature parsing, preset allow-list (`__proto__`, `toString`, injected text)
and the parser (markdown tolerance, malformed lines, HTML kept inert, segment cap).
The live API was also exercised with `curl`: no key / wrong key (401), missing file (400), disguised files (415),
bad temperature (400), unknown preset (400), 20 MB upload (413), and the 6th request in a minute (429 with `Retry-After`).

## Known limitations (what I would do next)
- **Shared-secret auth is basic.** Use real user login (OIDC) and per-user quotas for production.
- **In-memory rate limiter** works for one server instance only. Use Redis or Upstash when scaling out.
- **`x-forwarded-for` is trusted** for the client address; only correct behind a proxy you control.
- **Inline upload** limits file size. Use the Gemini Files API or chunking for long recordings.
- **Privacy:** audio goes to a third-party model. Add a retention policy, consent, and redaction for sensitive recordings.
- **Prompt injection cannot be fully eliminated.** The mitigations reduce the impact: the model has no tools and no secrets in its context, and the output is validated.
- Add a CSP header, structured audit logging, and dependency scanning (`npm audit`) in CI.
