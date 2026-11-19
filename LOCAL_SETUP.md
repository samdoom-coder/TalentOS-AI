# TalentOS AI — updated voice build

This archive contains the updated source **without** `node_modules`, `.next`, the
SQLite dev database, uploads, or `.env`. Your API keys are not included.

## Local setup

```bash
cd TalentOS-AI
npm install

cp .env.example .env
```

Edit `.env`:

```bash
SARVAM_API_KEY="sk_your_key"
FEATURE_VOICE_INTERVIEW="true"
AI_PROVIDER="sarvam"            # or leave blank to auto-select Sarvam
SARVAM_TTS_MODEL="bulbul:v3"
SARVAM_TTS_SPEAKER="priya"      # or shubh, simran_en_customer (v4-flash)

# Realtime live captions (local)
VOICE_REALTIME_WS_URL="ws://localhost:3001"
VOICE_ALLOWED_ORIGINS="http://localhost:3000"
```

Create/seed the local database:

```bash
npm run db:push
npm run db:seed
```

Run two processes:

```bash
# terminal 1 — web app
npm run dev

# terminal 2 — realtime voice WebSocket proxy (live captions)
npm run voice:realtime
```

Open **http://localhost:3000**.

Demo logins (password `password123`):

- Recruiter: `ava@acme.ai`
- Candidate: `candidate@example.com`

## What is included

- Sarvam LLM provider (`sarvam-105b`, `sarvam-105b-conversations`)
- Sarvam Saaras STT + Bulbul TTS
- Sarvam realtime WebSocket STT proxy with live captions
- Token-streamed AI replies (SSE) and word-synced AI captions
- Prefetched/parallel TTS
- Auto barge-in (toggle in the voice panel)
- Voice commands: repeat, skip, clarify, pause
- Recruiter-defined interviewer name/persona
- Postgres migration for the new interview columns
- Docs in `docs/sarvam.md`

## Production notes

- Expose the voice proxy port (`3001` by default) over TLS and set
  `VOICE_REALTIME_WS_URL="wss://voice.yourdomain.com"`.
- Set `VOICE_ALLOWED_ORIGINS` to your web app origin.
- For Postgres: `npm run db:deploy` (the new migration is in
  `prisma/postgres/migrations/20261119000000_interview_persona_voice`).
- A Docker Compose `voice` service is included in
  `infrastructure/docker/docker-compose.yml`.
