/**
 * Sarvam realtime STT WebSocket proxy.
 *
 * Browsers cannot safely hold the Sarvam api-subscription-key, and Sarvam's
 * realtime socket authenticates with a header. This small service:
 *   1. verifies a short-lived voice token minted by the Next app,
 *   2. opens the Sarvam realtime STT socket with the server-side key,
 *   3. relays JSON audio/transcript events between browser and Sarvam.
 *
 * Run: npm run voice:realtime
 * Env: SARVAM_API_KEY, AUTH_SECRET, VOICE_WS_PORT (default 3001),
 *      VOICE_ALLOWED_ORIGINS (optional comma-separated origins).
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { jwtVerify } from "jose";

function loadEnv() {
  try {
    for (const raw of readFileSync(".env", "utf8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq < 1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    // .env is optional in container/secret-manager deployments.
  }
}
loadEnv();

const PORT = Number(process.env.VOICE_WS_PORT ?? 3001);
const SARVAM_KEY = process.env.SARVAM_API_KEY ?? process.env.SARVAM_API_SUBSCRIPTION_KEY ?? "";
const AUTH_SECRET = process.env.AUTH_SECRET;
const ALLOWED_ORIGINS = (process.env.VOICE_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!SARVAM_KEY) {
  console.error("[voice-ws] SARVAM_API_KEY is required");
  process.exit(1);
}
if (!AUTH_SECRET || AUTH_SECRET.length < 32) {
  console.error("[voice-ws] AUTH_SECRET (32+ chars) is required");
  process.exit(1);
}
const secret = new TextEncoder().encode(AUTH_SECRET);

function normalizeLanguage(raw: string | null): string {
  const value = (raw ?? process.env.SARVAM_STT_LANGUAGE ?? "auto").trim();
  if (!value || value === "unknown" || value === "auto") return "auto";
  return /^[a-z]{2,3}(-[A-Za-z]{2})?$/.test(value) ? value : "auto";
}

const httpServer = createServer((req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "voice-realtime", provider: "sarvam" }));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

const wss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", async (req, socket, head) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/" && url.pathname !== "/voice") throw new Error("bad path");
    if (ALLOWED_ORIGINS.length && !ALLOWED_ORIGINS.includes(req.headers.origin ?? "")) {
      throw new Error("origin not allowed");
    }
    const token = url.searchParams.get("token") ?? "";
    const { payload } = await jwtVerify(token, secret, { issuer: "talentos", audience: "voice-realtime" });
    if (payload.scope !== "voice:realtime") throw new Error("wrong scope");

    (req as unknown as { voiceUser: string; voiceLanguage: string }).voiceUser = String(payload.sub ?? "");
    (req as unknown as { voiceUser: string; voiceLanguage: string }).voiceLanguage = normalizeLanguage(
      url.searchParams.get("language")
    );
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  } catch {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
  }
});

wss.on("connection", (browser: WebSocket, req) => {
  const meta = req as unknown as { voiceUser: string; voiceLanguage: string };
  const sarvamUrl = new URL("wss://api.sarvam.ai/speech-to-text-realtime/ws");
  sarvamUrl.searchParams.set("language_code", meta.voiceLanguage || "auto");
  sarvamUrl.searchParams.set("model", process.env.SARVAM_STT_REALTIME_MODEL ?? "saaras:v4");
  sarvamUrl.searchParams.set("stream_type", process.env.SARVAM_STT_STREAM_TYPE ?? "fast");
  sarvamUrl.searchParams.set("encoding", "linear16");
  sarvamUrl.searchParams.set("sample_rate", "16000");
  sarvamUrl.searchParams.set("endpointing", "manual");

  const sarvam = new WebSocket(sarvamUrl, {
    headers: { "api-subscription-key": SARVAM_KEY },
  });

  const pending: string[] = [];
  let closed = false;

  const closeBoth = () => {
    if (closed) return;
    closed = true;
    try { browser.close(); } catch { /* noop */ }
    try { sarvam.close(); } catch { /* noop */ }
  };

  browser.on("message", (data, isBinary) => {
    if (isBinary) return;
    const text = data.toString();
    try {
      const event = JSON.parse(text)?.event;
      if (!["audio_input", "speech_start", "speech_end", "flush", "end", "ping", "config.update"].includes(event)) return;
    } catch {
      return;
    }
    if (sarvam.readyState === WebSocket.OPEN) sarvam.send(text);
    else if (sarvam.readyState === WebSocket.CONNECTING) pending.push(text);
  });

  sarvam.on("open", () => {
    for (const msg of pending.splice(0)) sarvam.send(msg);
    console.info(`[voice-ws] connected user=${meta.voiceUser.slice(0, 8)} language=${meta.voiceLanguage}`);
  });

  sarvam.on("message", (data, isBinary) => {
    if (!isBinary && browser.readyState === WebSocket.OPEN) browser.send(data.toString());
  });

  sarvam.on("error", (e) => {
    console.warn("[voice-ws] sarvam error", e instanceof Error ? e.message : e);
    if (browser.readyState === WebSocket.OPEN) {
      browser.send(JSON.stringify({ event: "error", code: "upstream_error", message: "Realtime STT connection failed.", is_fatal: true }));
    }
    closeBoth();
  });

  sarvam.on("close", (code) => {
    if (!closed) {
      console.info(`[voice-ws] sarvam closed code=${code}`);
      closeBoth();
    }
  });

  browser.on("close", closeBoth);
  browser.on("error", closeBoth);
});

httpServer.listen(PORT, "0.0.0.0", () => {
  console.info(`[voice-ws] listening on :${PORT}`);
});
