# Sarvam AI integration

TalentOS now supports Sarvam for **all three** interview layers:

| Layer | Sarvam product | Code |
| --- | --- | --- |
| LLM / interviewer brain | Sarvam-M (`sarvam-105b`, `sarvam-105b-conversations`) | `lib/ai/providers/sarvam.ts` |
| Speech-to-text | Saaras (`saaras:v4`, REST) | `lib/voice/voice.ts` (`SarvamSTT`) |
| Text-to-speech | Bulbul (`bulbul:v3` / `bulbul:v4-flash`, REST) | `lib/voice/voice.ts` (`SarvamTTS`) |

The same `SARVAM_API_KEY` (the `api-subscription-key` from the Sarvam dashboard) enables all of them.

## 1. Configure

```bash
# .env
SARVAM_API_KEY="sk_..."
FEATURE_VOICE_INTERVIEW="true"
# AI_PROVIDER can stay blank: Sarvam is auto-selected when the key is present.
# Pin it explicitly if you also have other provider keys:
AI_PROVIDER="sarvam"

# Optional model/voice tuning
SARVAM_REASONING_MODEL="sarvam-105b"
SARVAM_CONVERSATION_MODEL="sarvam-105b-conversations"
SARVAM_REASONING_EFFORT="off"       # off (default) | low | medium | high | max
SARVAM_STT_MODEL="saaras:v4"
SARVAM_TTS_MODEL="bulbul:v3"
SARVAM_TTS_SPEAKER="shubh"          # or priya, ritu, simran_en_customer (v4-flash)
SARVAM_TTS_LANGUAGE="en-IN"         # default; en-IN, hi-IN, ta-IN, te-IN, ...
SARVAM_STT_LANGUAGE="unknown"       # auto-detect; or force en-IN/hi-IN/...
```

Then apply the new interview columns and restart:

```bash
npm run db:push       # SQLite dev (Postgres: npm run db:deploy)
npm run dev
```

`AI_PROVIDER=mock` still works offline. When `SARVAM_API_KEY` is present it is also the
preferred STT/TTS provider; override with `VOICE_STT_PROVIDER` / `VOICE_TTS_PROVIDER`
(`sarvam | openai | deepgram | elevenlabs | passthrough`).

## 2. Interviewer persona (system prompt)

Recruiters set two fields when creating (or editing) an interview:

- **Interviewer name** — e.g. `Meera`.
- **Persona / system prompt** — e.g. *“You are a warm but rigorous senior engineering
  manager. Focus on system-design trade-offs, ask for metrics, and challenge vague
  claims politely.”*

The persona is appended to the audited `interview_reply` baseline prompt by
`buildInterviewerSystemPrompt()` (`lib/ai/prompts/interviewer.ts`). Safety and fairness
rules are appended **after** the persona, so a persona can change tone/background/focus
but cannot remove the guardrails or promise outcomes. Every generation is still recorded
in `ai_runs`.

## 3. Voice interview flow

The candidate page (`app/candidate/interviews/[id]/page.tsx`) implements a hands-free,
turn-based conversation:

1. Candidate clicks **Start voice conversation** (this user gesture unlocks audio).
2. Browser records with `MediaRecorder` and a small RMS VAD auto-stops after ~1.2s of silence.
3. Audio is uploaded to `POST /api/v1/voice/transcribe` → Sarvam Saaras.
4. Transcript goes to `POST /api/v1/interviews/sessions/[sid]/message` → Sarvam-M with the recruiter persona.
5. Reply is synthesized by `POST /api/v1/voice/synthesize` → Sarvam Bulbul and auto-played.
6. Listening restarts automatically; the candidate can interrupt/stop at any time.
   If Sarvam TTS is unavailable the browser `speechSynthesis` fallback is used.

Latency is typically ~1–3s per turn depending on STT, LLM and TTS response times.

## 4. Real-time voice + live captions

The voice UI now has two modes:

1. **Realtime mode (recommended)** — `scripts/voice-realtime-server.ts` is a small
   WebSocket proxy. The browser streams 16 kHz PCM to Sarvam's realtime STT
   (`saaras:v4`, manual endpointing) and renders `transcript.partial` events as
   captions while the candidate is still speaking. On `transcript.final`, the
   reply is streamed token-by-token from Sarvam and TTS starts on the first
   completed sentence instead of waiting for the whole reply.
2. **REST fallback** — if `VOICE_REALTIME_WS_URL` is unset, the browser records
   with `MediaRecorder`, uploads to `/voice/transcribe`, then plays TTS.

### Run the realtime proxy

```bash
# terminal 2 (or a separate container)
npm run voice:realtime        # ws://localhost:3001/health for checks
```

Expose port `3001` over TLS (Cloudflare tunnel, nginx, Fly, Render, etc.) and set:

```bash
VOICE_REALTIME_WS_URL="wss://your-voice-host.example.com"
VOICE_ALLOWED_ORIGINS="https://your-app.example.com"
```

Restart the web app. The candidate session response then includes
`voice.realtimeUrl`, and the UI switches to live captions automatically.

The proxy verifies a short-lived `voice:realtime` JWT minted by
`POST /api/v1/voice/realtime-token`; the Sarvam API key never reaches the browser.
Cloudflare quick tunnels support WebSockets, but the URL changes each restart.

### AI text streaming + TTS prefetch

`POST /api/v1/interviews/sessions/[sid]/message/stream` returns SSE:
`start` → `token` deltas → `done` (or `error`). The non-streaming `/message`
route remains for API clients.

TTS is queued per sentence and **prefetched**: up to two upcoming sentences are
synthesized concurrently while the current sentence plays, so there are no
synthesis gaps between sentences. The AI caption reveals word-by-word from the
actual audio clock (not ahead of the voice).

> True chunked WebSocket TTS (`text-to-speech/stream` / WebSocket) can reduce
> first-audio time further; the current implementation uses the REST TTS
> endpoint with parallel prefetch.

### Auto barge-in + voice commands

While Meera is speaking, a local echo-cancelled mic monitor listens for the
candidate. If sustained speech is detected, playback stops, the LLM stream is
cancelled, and realtime listening restarts. There is a checkbox in the voice
panel to disable this if the room has heavy echo.

Short utterances are handled locally without an LLM call:

| You say | Action |
| --- | --- |
| “repeat / repeat the question / say that again” | Replays the last AI question |
| “skip / next question / move on” | Asks the AI for the next question |
| “clarify / I don’t understand” | Asks the AI to clarify |
| “pause / stop” | Pauses voice mode |

Commands only match very short utterances (≤ 6 words), so normal answers are
never mistaken for a command.

## 5. Troubleshooting

| Symptom | Fix |
| --- | --- |
| `SARVAM_API_KEY is not configured` | Set the key; use `AI_PROVIDER=sarvam` for the LLM. |
| `Sarvam error: 403` | Key is invalid / not enabled for the model. Check the Sarvam dashboard. |
| TTS 422 `invalid speaker` | Speaker must match the model: v3 `shubh`, v4-flash `shubh_enhi_ads` / `simran_en_customer`. |
| No mic prompt | Browsers require HTTPS or `localhost` for `getUserMedia`. |
| Voice sounds English-only | Set `voiceLanguage` per interview and choose a matching Bulbul speaker/language. |
| `bulbul:v4-flash` unavailable | Use `SARVAM_TTS_MODEL="bulbul:v3"` (default). |
| LLM returns empty content / `finish_reason=length` | Reasoning consumed the token budget. Keep `SARVAM_REASONING_EFFORT="off"` or raise the task’s `maxTokens`. |
