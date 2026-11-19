"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { Card, Button, ErrorState } from "@/components/ui/primitives";

interface Msg { speaker: string; message: string }

interface VoiceConfig {
  enabled: boolean;
  mode: string;
  language: string;
  speaker: string | null;
  providers: { stt: string; tts: string };
  realtimeUrl?: string | null;
}

type VoiceState = "idle" | "connecting" | "listening" | "transcribing" | "thinking" | "speaking";

interface TtsItem {
  text: string;
  language?: string;
  controller?: AbortController;
  promise?: Promise<Blob>;
  settled: boolean;
}

interface BargeMonitor {
  ctx: AudioContext;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  mute: GainNode;
  startedAt: number;
}

interface RealtimeSession {
  ws: WebSocket;
  ctx: AudioContext;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  mute: GainNode;
  startedAt: number;
  hasSpeech: boolean;
  silenceStart: number;
  lastPartial: string;
  awaitingFinal: boolean;
  finished: boolean;
  endTimer: number | null;
  openTimer: number | null;
  lastLevelAt: number;
  pcmChunks: Uint8Array[];
}

const VOICE_LABEL: Record<VoiceState, string> = {
  idle: "Ready",
  connecting: "Connecting microphone…",
  listening: "Listening… speak naturally",
  transcribing: "Transcribing your answer…",
  thinking: "AI interviewer is thinking…",
  speaking: "AI interviewer is speaking…",
};

function pcm16Chunk(input: Float32Array, inputRate: number): { base64: string; bytes: Uint8Array } {
  const ratio = inputRate / 16000;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const pcm = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    const frac = idx - i0;
    const sample = (input[i0] ?? 0) * (1 - frac) + (input[i0 + 1] ?? input[i0] ?? 0) * frac;
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return { base64: btoa(binary), bytes };
}

/** Build a WAV file from the PCM chunks captured during a realtime turn. */
function pcmToWav(chunks: Uint8Array[]): Blob {
  const dataLength = chunks.reduce((n, c) => n + c.length, 0);
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);      // fmt chunk size
  view.setUint16(20, 1, true);       // PCM
  view.setUint16(22, 1, true);       // mono
  view.setUint32(24, 16000, true);   // sample rate
  view.setUint32(28, 32000, true);   // byte rate
  view.setUint16(32, 2, true);       // block align
  view.setUint16(34, 16, true);      // bits per sample
  write(36, "data");
  view.setUint32(40, dataLength, true);
  const out = new Uint8Array(buffer);
  let offset = 44;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return new Blob([out], { type: "audio/wav" });
}

function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*_`>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function countWords(text: string): number {
  return cleanForSpeech(text).split(/\s+/).filter(Boolean).length;
}

export default function CandidateInterviewPage() {
  const { id } = useParams<{ id: string }>();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const msgsRef = useRef<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [voice, setVoice] = useState<VoiceConfig | null>(null);
  const [voiceMode, setVoiceMode] = useState(false);
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [voiceErr, setVoiceErr] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [liveCaption, setLiveCaption] = useState("");
  const [realtimeActive, setRealtimeActive] = useState(false);
  const [spokenWords, setSpokenWords] = useState(0);
  const [revealActive, setRevealActive] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [autoBargeIn, setAutoBargeIn] = useState(true);
  const [micState, setMicState] = useState<"unknown" | "checking" | "ready" | "denied" | "unsupported" | "insecure">("unknown");
  const [embedded, setEmbedded] = useState(false);
  const [inAppBrowser, setInAppBrowser] = useState(false);

  const bottomRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const vadFrameRef = useRef<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const speakResolveRef = useRef<(() => void) | null>(null);
  const speakSeqRef = useRef(0);
  const ttsItemsRef = useRef<TtsItem[]>([]);
  const ttsDrainRef = useRef<Promise<void> | null>(null);
  const ttsGenRef = useRef(0);
  const streamAbortRef = useRef<AbortController | null>(null);
  const sendSeqRef = useRef(0);
  const realtimeRef = useRef<RealtimeSession | null>(null);
  const bargeMonitorRef = useRef<BargeMonitor | null>(null);
  const bargeTriggeredRef = useRef(false);
  const startingBargeRef = useRef(false);
  const autoBargeInRef = useRef(true);
  const realtimeDisabledRef = useRef(false);
  const resumeListeningRef = useRef<() => Promise<void>>(async () => {});
  const languageRef = useRef<string | undefined>(undefined);
  const spokenWordsRef = useRef(0);
  const fullWordCountRef = useRef(0);
  const stopReasonRef = useRef<"silence" | "manual" | "max" | "cancel" | "nospeech" | null>(null);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);
  const voiceRef = useRef<VoiceConfig | null>(null);
  const voiceModeRef = useRef(false);
  const doneRef = useRef(false);
  const busyRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);

  useEffect(() => { voiceRef.current = voice; }, [voice]);
  useEffect(() => { msgsRef.current = msgs; }, [msgs]);
  useEffect(() => { voiceModeRef.current = voiceMode; }, [voiceMode]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    setEmbedded(window.self !== window.top);
    const ua = navigator.userAgent;
    setInAppBrowser(/(FBAN|FBAV|Instagram|Line\/|WhatsApp|Twitter|Snapchat|MicroMessenger|WebView|; wv\))/i.test(ua));
    if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
      setMicState("insecure");
    } else if (!navigator.mediaDevices?.getUserMedia) {
      setMicState("unsupported");
    }
    // Reflect a previously remembered browser block immediately (Chrome/Edge).
    let perm: PermissionStatus | null = null;
    const sync = () => {
      if (!perm) return;
      if (perm.state === "denied") {
        setMicState("denied");
        setVoiceErr(
          `The browser has blocked the microphone for ${location.origin}. Click the lock/site-settings icon in the address bar → Microphone → Allow, then reload.` +
            (/(FBAN|FBAV|Instagram|Line\/|WhatsApp|Twitter|Snapchat|MicroMessenger|WebView|; wv\))/i.test(navigator.userAgent)
              ? " In-app browsers usually block the mic — open the link in Chrome or Safari."
              : "")
        );
      } else if (perm.state === "granted") {
        setMicState("ready");
      }
    };
    navigator.permissions
      ?.query({ name: "microphone" as PermissionName })
      .then((p) => {
        perm = p;
        sync();
        p.addEventListener?.("change", sync);
      })
      .catch(() => undefined);
    return () => {
      perm?.removeEventListener?.("change", sync);
    };
  }, []);
  useEffect(() => { doneRef.current = done; }, [done]);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [msgs]);
  useEffect(() => {
    if (!sessionId || done) return;
    const t = setInterval(() => setElapsed((e) => e + 1), 1000);
    return () => clearInterval(t);
  }, [sessionId, done]);

  const stopBargeMonitor = useCallback(() => {
    const m = bargeMonitorRef.current;
    bargeMonitorRef.current = null;
    if (!m) return;
    try { m.processor.onaudioprocess = null; } catch { /* noop */ }
    try { m.source.disconnect(); } catch { /* noop */ }
    try { m.processor.disconnect(); } catch { /* noop */ }
    try { m.mute.disconnect(); } catch { /* noop */ }
    m.stream.getTracks().forEach((t) => t.stop());
    void m.ctx.close().catch(() => undefined);
  }, []);

  const stopPlayback = useCallback(() => {
    stopBargeMonitor();
    speakSeqRef.current += 1;
    ttsGenRef.current += 1;
    for (const item of ttsItemsRef.current) item.controller?.abort();
    ttsItemsRef.current = [];
    ttsDrainRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    speakResolveRef.current?.();
    speakResolveRef.current = null;
    setVoiceState("idle");
  }, [stopBargeMonitor]);

  const cleanupRecording = useCallback(() => {
    if (vadFrameRef.current !== null) cancelAnimationFrame(vadFrameRef.current);
    vadFrameRef.current = null;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    mediaRef.current = null;
    chunksRef.current = [];
    setMicLevel(0);
  }, []);

  const cleanupRealtime = useCallback(() => {
    const rt = realtimeRef.current;
    realtimeRef.current = null;
    setRealtimeActive(false);
    setLiveCaption("");
    setMicLevel(0);
    setRecording(false);
    if (!rt) return;
    rt.finished = true;
    if (rt.endTimer !== null) window.clearTimeout(rt.endTimer);
    if (rt.openTimer !== null) window.clearTimeout(rt.openTimer);
    try { rt.processor.onaudioprocess = null; } catch { /* noop */ }
    try { rt.source.disconnect(); } catch { /* noop */ }
    try { rt.processor.disconnect(); } catch { /* noop */ }
    try { rt.mute.disconnect(); } catch { /* noop */ }
    rt.stream.getTracks().forEach((t) => t.stop());
    void rt.ctx.close().catch(() => undefined);
    try {
      if (rt.ws.readyState === WebSocket.OPEN) rt.ws.send(JSON.stringify({ event: "end" }));
      rt.ws.close();
    } catch { /* noop */ }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      voiceModeRef.current = false;
      stopReasonRef.current = "cancel";
      const rec = mediaRef.current;
      if (rec && rec.state !== "inactive") rec.stop();
      cleanupRecording();
      cleanupRealtime();
      stopBargeMonitor();
      if (audioRef.current) audioRef.current.pause();
      if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    };
  }, [cleanupRecording, cleanupRealtime, stopBargeMonitor]);

  /**
   * All playback paths are bounded by a timer. A blocked/suspended audio element
   * or speechSynthesis queue must never prevent the mic from starting again.
   */
  function playWithTimeout(setup: (done: () => void) => void, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve();
      };
      const timer = window.setTimeout(done, timeoutMs);
      speakResolveRef.current = done;
      setup(done);
    });
  }

  async function fetchTtsAudio(text: string, languageOverride?: string, external?: AbortSignal): Promise<Blob> {
    console.info("[voice] tts fetch chars", cleanForSpeech(text).length);
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (external?.aborted) abort();
    external?.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(abort, 20_000);
    try {
      const res = await fetch("/api/v1/voice/synthesize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: cleanForSpeech(text),
          voice: voiceRef.current?.speaker ?? undefined,
          language: languageOverride ?? voiceRef.current?.language ?? undefined,
        }),
        signal: controller.signal,
      });
      console.info("[voice] tts response", res.status);
      if (!res.ok) throw new Error("TTS unavailable");
      return await res.blob();
    } finally {
      window.clearTimeout(timer);
      external?.removeEventListener("abort", abort);
    }
  }

  async function playTts(
    text: string,
    languageOverride?: string,
    options?: { reveal?: boolean },
    blob?: Blob
  ): Promise<void> {
    const clean = cleanForSpeech(text);
    if (!clean) return;
    if (options?.reveal && !voiceModeRef.current) return;

    const reveal = options?.reveal === true && voiceModeRef.current;
    const segmentWords = reveal ? countWords(clean) : 0;
    const baseWords = spokenWordsRef.current;
    const seq = ++speakSeqRef.current;
    setVoiceState("speaking");
    if (reveal) void startBargeMonitor();
    const maxMs = Math.min(45_000, Math.max(8_000, clean.length * 90));

    const setRevealed = (count: number) => {
      if (!reveal || seq !== speakSeqRef.current) return;
      const capped = fullWordCountRef.current ? Math.min(count, fullWordCountRef.current) : count;
      if (capped > spokenWordsRef.current) {
        spokenWordsRef.current = capped;
        setSpokenWords(capped);
      }
    };

    try {
      if (blob) {
        const url = URL.createObjectURL(blob);
        await playWithTimeout((done) => {
          const audio = new Audio(url);
          audioRef.current = audio;
          let raf = 0;
          const finish = () => {
            if (raf) cancelAnimationFrame(raf);
            URL.revokeObjectURL(url);
            done();
          };
          audio.onended = finish;
          audio.onerror = finish;
          const tick = () => {
            if (seq !== speakSeqRef.current) return;
            if (reveal && Number.isFinite(audio.duration) && audio.duration > 0) {
              // Word-level pacing from the actual audio clock.
              setRevealed(baseWords + Math.floor(segmentWords * Math.min(1, audio.currentTime / audio.duration)));
            }
            if (!audio.ended && !audio.paused) raf = requestAnimationFrame(tick);
          };
          void audio.play().then(() => {
            if (reveal) raf = requestAnimationFrame(tick);
          }).catch(finish);
        }, maxMs);
      } else {
        // Browser voice fallback (Sarvam TTS unavailable).
        await playWithTimeout((done) => {
          if (typeof window === "undefined" || !("speechSynthesis" in window)) return done();
          const u = new SpeechSynthesisUtterance(clean);
          u.lang = languageOverride === "hi-IN" || languageOverride === "ta-IN" || languageOverride === "te-IN" ? languageOverride : "en-IN";
          u.onboundary = (ev) => {
            if (reveal && ev.name === "word") {
              setRevealed(baseWords + countWords(clean.slice(0, ev.charIndex)));
            }
          };
          u.onend = done;
          u.onerror = done;
          window.speechSynthesis.speak(u);
        }, maxMs);
      }
    } finally {
      if (reveal && seq === speakSeqRef.current) setRevealed(baseWords + segmentWords);
      speakResolveRef.current = null;
      audioRef.current = null;
      if (mountedRef.current && seq === speakSeqRef.current) setVoiceState("idle");
    }
  }

  async function speak(text: string, languageOverride?: string, options?: { reveal?: boolean }): Promise<void> {
    const clean = cleanForSpeech(text);
    if (!clean) return;
    const startSeq = speakSeqRef.current;
    try {
      const blob = await fetchTtsAudio(clean, languageOverride);
      if (startSeq !== speakSeqRef.current) return;
      await playTts(clean, languageOverride, options, blob);
    } catch {
      if (startSeq !== speakSeqRef.current) return;
      await playTts(clean, languageOverride, options);
    } finally {
      stopBargeMonitor();
    }
  }

  async function startBargeMonitor() {
    if (!autoBargeInRef.current) return;
    if (!voiceModeRef.current || bargeMonitorRef.current || startingBargeRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia) return;
    startingBargeRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (!voiceModeRef.current || doneRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const ctx = new AudioContext();
      void ctx.resume().catch(() => undefined);
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      source.connect(processor);
      processor.connect(mute);
      mute.connect(ctx.destination);
      const monitor: BargeMonitor = {
        ctx, stream, source, processor, mute,
        startedAt: performance.now(),
      };
      bargeMonitorRef.current = monitor;
      bargeTriggeredRef.current = false;
      let speechStart = 0;

      processor.onaudioprocess = (e) => {
        if (bargeTriggeredRef.current || bargeMonitorRef.current !== monitor) return;
        if (!voiceModeRef.current || doneRef.current) return;
        const audio = audioRef.current;
        // Only look for barge-in while AI audio is actually playing.
        if (!audio || audio.paused || audio.ended) {
          speechStart = 0;
          return;
        }
        if (performance.now() - monitor.startedAt < 800) return; // echo warm-up
        const data = e.inputBuffer.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        const now = performance.now();
        if (rms > 0.045) {
          if (!speechStart) speechStart = now;
          if (now - speechStart > 400) {
            bargeTriggeredRef.current = true;
            void handleBargeIn();
          }
        } else {
          speechStart = 0;
        }
      };
    } catch {
      // Optional enhancement; the button remains available if the monitor fails.
    } finally {
      startingBargeRef.current = false;
    }
  }

  async function handleBargeIn() {
    stopBargeMonitor();
    await interruptAndListen();
  }

  function ensureTtsStarted(item: TtsItem): Promise<Blob> {
    if (item.promise) return item.promise;
    const controller = new AbortController();
    const promise = fetchTtsAudio(item.text, item.language, controller.signal);
    item.controller = controller;
    item.promise = promise;
    item.settled = false;
    promise.finally(() => { item.settled = true; }).catch(() => undefined);
    return promise;
  }

  /** Keep the next one/two sentences synthesizing while the current one plays. */
  function pumpTtsPrefetch() {
    let running = ttsItemsRef.current.filter((i) => i.promise && !i.settled).length;
    for (const item of ttsItemsRef.current) {
      if (running >= 2) break;
      if (!item.promise) {
        ensureTtsStarted(item);
        running++;
      }
    }
  }

  function enqueueSpeech(text: string) {
    const clean = cleanForSpeech(text).trim();
    if (!clean || !voiceModeRef.current) return;
    ttsItemsRef.current.push({ text: clean, language: languageRef.current, settled: false });
    pumpTtsPrefetch();
    if (ttsDrainRef.current) return;

    const gen = ttsGenRef.current;
    ttsDrainRef.current = (async () => {
      try {
        while (ttsItemsRef.current.length && gen === ttsGenRef.current && voiceModeRef.current) {
          const next = ttsItemsRef.current.shift();
          if (!next) break;
          pumpTtsPrefetch();
          let blob: Blob | undefined;
          try {
            blob = await ensureTtsStarted(next);
          } catch {
            blob = undefined;
          }
          if (gen !== ttsGenRef.current) return;
          await playTts(next.text, next.language, { reveal: true }, blob);
        }
      } finally {
        if (gen === ttsGenRef.current) {
          ttsDrainRef.current = null;
          stopBargeMonitor();
        }
      }
    })();
  }

  async function waitForSpeechQueue() {
    const pending = ttsDrainRef.current;
    if (pending) await pending;
  }

  function revealFullReply() {
    spokenWordsRef.current = fullWordCountRef.current;
    setSpokenWords(spokenWordsRef.current);
    setRevealActive(false);
  }

  /** Extract complete sentences so TTS can start before the full reply arrives. */
  function takeSentences(buffer: string): { sentences: string[]; rest: string } {
    const sentences: string[] = [];
    let rest = buffer;
    while (true) {
      const match = /[.!?](\s|$)/.exec(rest);
      if (!match) break;
      const end = match.index + 1;
      const sentence = rest.slice(0, end).trim();
      if (sentence) sentences.push(sentence);
      rest = rest.slice(end).replace(/^\s+/, "");
    }
    // Also flush completed markdown lines (bullet lists) as speech segments.
    while (rest.includes("\n")) {
      const idx = rest.indexOf("\n");
      const line = rest.slice(0, idx).trim();
      if (line) sentences.push(line);
      rest = rest.slice(idx + 1).replace(/^\s+/, "");
    }
    // If a sentence is still long, start audio on a clause instead of waiting
    // for the full stop. This is the difference between ~0.2s and ~1.5s to
    // first sound for a long first sentence.
    while (rest.length > 80) {
      const clause = /[,;:]\s/.exec(rest);
      if (!clause) break;
      const end = clause.index + 1;
      const chunk = rest.slice(0, end).trim();
      if (chunk.length < 35) break;
      sentences.push(chunk);
      rest = rest.slice(end).replace(/^\s+/, "");
    }
    return { sentences, rest };
  }

  const startListening = useCallback(async () => {
    if (!voiceModeRef.current || doneRef.current || busyRef.current) return;
    if (startingRef.current || mediaRef.current || realtimeRef.current) return;
    startingRef.current = true;
    setVoiceErr(null);
    setMicLevel(0);
    setVoiceState("connecting");
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        setMicState("unsupported");
        throw new Error("This browser does not support microphone capture.");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      setMicState("ready");
      if (!voiceModeRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        setVoiceState("idle");
        return;
      }
      streamRef.current = stream;
      const mimeType = typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "";
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      mediaRef.current = rec;
      chunksRef.current = [];
      stopReasonRef.current = null;

      rec.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      rec.onstop = () => {
        const reason = stopReasonRef.current;
        // Drop ";codecs=opus": Sarvam's STT allowlist expects the base MIME.
        const blob = new Blob(chunksRef.current, { type: (rec.mimeType || "audio/webm").split(";")[0] });
        cleanupRecording();
        setRecording(false);
        if (reason === "cancel" || !voiceModeRef.current || doneRef.current) {
          setVoiceState("idle");
          return;
        }
        if (reason === "nospeech") {
          setVoiceState("idle");
          // The microphone opened fine — we just heard nothing. Keep the label
          // accurate so "Mic blocked" is reserved for real permission failures.
          setMicState("ready");
          setVoiceErr("No sound was detected. Read the question above, then click Start voice conversation and speak. You can also click Test mic.");
          setVoiceMode(false);
          voiceModeRef.current = false;
          return;
        }
        if (blob.size < 2000) {
          setVoiceState("idle");
          window.setTimeout(() => { if (mountedRef.current) void startListening(); }, 500);
          return;
        }
        void transcribeAndSend(blob);
      };

      rec.start(250);
      setRecording(true);
      setVoiceState("listening");

      // Lightweight VAD: auto-stop after ~1.2s of silence once speech started.
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) {
        const ctx = new Ctx();
        audioCtxRef.current = ctx;
        void ctx.resume().catch(() => undefined);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        ctx.createMediaStreamSource(stream).connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        let hasSpeech = false;
        let silenceStart = 0;
        let lastLevel = 0;
        const startedAt = performance.now();
        const tick = () => {
          if (!mountedRef.current || mediaRef.current !== rec || rec.state !== "recording") return;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / data.length);
          const now = performance.now();
          if (now - lastLevel > 120) {
            lastLevel = now;
            setMicLevel(Math.min(100, Math.round(rms * 500)));
          }
          if (rms > 0.02) {
            hasSpeech = true;
            silenceStart = 0;
          } else if (hasSpeech) {
            if (!silenceStart) silenceStart = now;
            if (now - silenceStart > 1800) {
              stopReasonRef.current = "silence";
              rec.stop();
              return;
            }
          }
          // Give the candidate time to read the question before assuming silence.
          if (!hasSpeech && now - startedAt > 25_000) {
            stopReasonRef.current = "nospeech";
            rec.stop();
            return;
          }
          if (now - startedAt > 45_000) {
            stopReasonRef.current = "max";
            rec.stop();
            return;
          }
          vadFrameRef.current = requestAnimationFrame(tick);
        };
        vadFrameRef.current = requestAnimationFrame(tick);
      }
    } catch (e) {
      const name = e instanceof DOMException ? e.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setMicState("denied");
        setVoiceErr(
          `The browser has blocked the microphone for ${location.origin}. Click the lock/site-settings icon in the address bar → Microphone → Allow, then reload.` +
            (inAppBrowser ? " In-app browsers usually block the mic — open the link in Chrome or Safari." : "")
        );
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setMicState("unsupported");
        setVoiceErr("No microphone was found. Connect a mic and reload.");
      } else if (name === "NotReadableError") {
        setVoiceErr("The microphone is busy in another app. Close it and click Speak again.");
      } else {
        setVoiceErr(e instanceof Error ? e.message : "Microphone unavailable — you can still continue by typing.");
      }
      setVoiceState("idle");
      setVoiceMode(false);
      voiceModeRef.current = false;
    } finally {
      startingRef.current = false;
    }
  }, [cleanupRecording]);

  const send = useCallback(async (textArg?: string, opts?: { language?: string }): Promise<string | null> => {
    const text = (textArg ?? input).trim();
    if (!text || !sessionIdRef.current || busyRef.current) return null;
    if (textArg === undefined) setInput("");
    if (opts?.language) languageRef.current = opts.language;

    // A manual/typed message interrupts ambient listening and playback.
    if (mediaRef.current && mediaRef.current.state !== "inactive") {
      stopReasonRef.current = "cancel";
      mediaRef.current.stop();
    }
    cleanupRealtime();
    stopPlayback();
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    const seq = ++sendSeqRef.current;

    setMsgs((m) => [...m, { speaker: "candidate", message: text }, { speaker: "ai", message: "" }]);
    setBusy(true);
    busyRef.current = true;
    spokenWordsRef.current = 0;
    fullWordCountRef.current = 0;
    setSpokenWords(0);
    setRevealActive(voiceModeRef.current);
    setVoiceState(voiceModeRef.current ? "thinking" : "idle");

    let reply = "";
    let pending = "";
    let streamError: string | null = null;

    const append = (delta: string) => {
      if (!delta) return;
      reply += delta;
      fullWordCountRef.current = countWords(cleanForSpeech(reply));
      setMsgs((m) => {
        const copy = m.slice();
        for (let i = copy.length - 1; i >= 0; i--) {
          if (copy[i].speaker === "ai") {
            copy[i] = { ...copy[i], message: copy[i].message + delta };
            break;
          }
        }
        return copy;
      });
      pending += delta;
      const { sentences, rest } = takeSentences(pending);
      pending = rest;
      for (const sentence of sentences) enqueueSpeech(sentence);
    };

    try {
      const res = await fetch(`/api/v1/interviews/sessions/${sessionIdRef.current}/message/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error?.message ?? `Reply stream failed (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          let event = "message";
          let data = "";
          for (const line of part.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (!data) continue;
          let payload: { delta?: string; reply?: string; message?: string } = {};
          try { payload = JSON.parse(data); } catch { continue; }
          if (event === "token") append(String(payload.delta ?? ""));
          else if (event === "done") {
            if (!reply) append(String(payload.reply ?? ""));
          } else if (event === "error") {
            throw new Error(String(payload.message ?? "AI stream failed"));
          }
        }
      }
    } catch (e) {
      if (controller.signal.aborted) {
        // Superseded by a newer turn; keep whatever text was already shown.
      } else {
        streamError = e instanceof Error ? e.message : "AI reply failed";
        if (!reply) {
          reply = "Sorry — I couldn't generate a reply. Please try again.";
          setMsgs((m) => {
            const copy = m.slice();
            for (let i = copy.length - 1; i >= 0; i--) {
              if (copy[i].speaker === "ai") { copy[i] = { ...copy[i], message: reply }; break; }
            }
            return copy;
          });
        }
      }
    } finally {
      if (seq === sendSeqRef.current) {
        setBusy(false);
        busyRef.current = false;
        streamAbortRef.current = null;
      }
    }

    if (streamError) setVoiceErr(streamError);
    if (seq !== sendSeqRef.current) return reply || null;

    if (reply) {
      const { sentences, rest } = takeSentences(pending);
      for (const sentence of sentences) enqueueSpeech(sentence);
      if (rest.trim()) enqueueSpeech(rest);
    }

    if (voiceModeRef.current && !doneRef.current && reply) {
      await waitForSpeechQueue();
      stopBargeMonitor();
      if (seq !== sendSeqRef.current) return reply;
      // Reveal any words the audio clock missed (e.g. fallback/timeout).
      spokenWordsRef.current = fullWordCountRef.current;
      setSpokenWords(spokenWordsRef.current);
      setRevealActive(false);
      if (voiceModeRef.current && !doneRef.current && mountedRef.current) {
        window.setTimeout(() => { if (mountedRef.current) void resumeListeningRef.current(); }, 150);
      }
    } else {
      setRevealActive(false);
      setVoiceState("idle");
    }
    return reply || null;
  }, [cleanupRealtime, input, stopPlayback]);

  async function transcribeAndSend(blob: Blob) {
    setVoiceState("transcribing");
    setVoiceErr(null);
    try {
      const form = new FormData();
      form.append("audio", blob, "answer.webm");
      if (voiceRef.current?.language) form.append("language", voiceRef.current.language);
      const res = await fetch("/api/v1/voice/transcribe", { method: "POST", body: form });
      const j = await res.json();
      if (!j.success) throw new Error(j.error?.message ?? "Transcription failed");
      const text = String(j.data.text ?? "").trim();
      if (!text) {
        setVoiceState("idle");
        setVoiceErr("I didn't catch that — try again.");
        if (voiceModeRef.current) window.setTimeout(() => { if (mountedRef.current) void resumeListeningRef.current(); }, 600);
        return;
      }
      const detected = typeof j.data.language === "string" && j.data.language !== "unknown" ? j.data.language : undefined;
      await send(text, { language: detected });
    } catch (e) {
      setVoiceState("idle");
      setVoiceErr(e instanceof Error ? e.message : "Could not transcribe audio.");
      setVoiceMode(false);
      voiceModeRef.current = false;
    }
  }

  async function recoverRealtimeAudio(rt: RealtimeSession) {
    if (rt.finished) return;
    rt.finished = true;
    const chunks = rt.pcmChunks;
    const totalBytes = chunks.reduce((n, c) => n + c.length, 0);
    console.info("[voice] recovering realtime audio bytes", totalBytes);
    cleanupRealtime();
    setVoiceState("idle");
    if (totalBytes > 3200) {
      setVoiceErr("Realtime connection dropped — recovering your answer from the captured audio…");
      await transcribeAndSend(pcmToWav(chunks));
      return;
    }
    setVoiceErr("The realtime connection dropped before I captured your answer. Click Start voice conversation and try again.");
    setVoiceMode(false);
    voiceModeRef.current = false;
  }

  function disableRealtimeConfig() {
    realtimeDisabledRef.current = true;
    setVoice((current) => {
      const next = current ? { ...current, realtimeUrl: null } : current;
      voiceRef.current = next;
      return next;
    });
  }

  async function fallbackToRest(reason: string) {
    console.info("[voice] realtime fallback:", reason);
    disableRealtimeConfig();
    startingRef.current = false;
    cleanupRealtime();
    setVoiceState("idle");
    setVoiceErr(reason);
    if (voiceModeRef.current && !doneRef.current) await startListening();
    else setVoiceMode(false);
  }

  async function startRealtimeListening() {
    if (!voiceModeRef.current || doneRef.current || busyRef.current) return;
    if (startingRef.current || mediaRef.current || realtimeRef.current) return;
    const baseUrl = voiceRef.current?.realtimeUrl;
    if (!baseUrl) {
      await startListening();
      return;
    }
    startingRef.current = true;
    setVoiceErr(null);
    // Do not say "Listening" until the socket is open and audio is flowing.
    setVoiceState("connecting");
    setMicState("checking");
    try {
      const tokenRes = await fetch("/api/v1/voice/realtime-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionIdRef.current }),
      });
      const tokenJson = await tokenRes.json();
      if (!tokenJson.success) {
        console.info("[voice] realtime token unavailable; using REST mode", tokenJson.error?.message ?? "");
        disableRealtimeConfig();
        startingRef.current = false;
        setVoiceState("idle");
        await startListening();
        return;
      }
      console.info("[voice] realtime token ok");
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser does not support microphone capture.");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      setMicState("ready");
      const ctx = new AudioContext();
      void ctx.resume().catch(() => undefined);
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0;

      const wsUrl = new URL(String(tokenJson.data.url));
      wsUrl.searchParams.set("token", String(tokenJson.data.token));
      wsUrl.searchParams.set("language", voiceRef.current?.language || "auto");
      const ws = new WebSocket(wsUrl.toString());
      const rt: RealtimeSession = {
        ws, ctx, stream, source, processor, mute,
        startedAt: performance.now(),
        hasSpeech: false,
        silenceStart: 0,
        lastPartial: "",
        awaitingFinal: false,
        finished: false,
        endTimer: null,
        openTimer: null,
        lastLevelAt: 0,
        pcmChunks: [],
      };
      realtimeRef.current = rt;

      rt.openTimer = window.setTimeout(() => {
        if (!rt.finished && ws.readyState !== WebSocket.OPEN) {
          void fallbackToRest("Realtime connection timed out — using recording mode instead.");
        }
      }, 7_000);

      ws.onopen = () => {
        console.info("[voice] realtime ws open");
        if (rt.openTimer !== null) { window.clearTimeout(rt.openTimer); rt.openTimer = null; }
        if (!voiceModeRef.current || rt.finished) { cleanupRealtime(); return; }
        try { ws.send(JSON.stringify({ event: "speech_start" })); } catch { /* noop */ }
        // Start audio only after the upstream socket is ready; otherwise the
        // first words are silently dropped.
        source.connect(processor);
        processor.connect(mute);
        mute.connect(ctx.destination);
        rt.startedAt = performance.now();
        rt.hasSpeech = false;
        rt.silenceStart = 0;
        setRealtimeActive(true);
        setRecording(true);
        setVoiceState("listening");
      };

      ws.onmessage = (ev) => {
        if (rt.finished) return;
        try {
          const msg = JSON.parse(String(ev.data)) as {
            event?: string;
            text?: string;
            message?: string;
            language?: string;
            is_fatal?: boolean;
          };
          if (msg.language) languageRef.current = msg.language;
          if (msg.event === "transcript.partial") {
            const text = String(msg.text ?? "").trim();
            if (text) {
              rt.hasSpeech = true;
              rt.lastPartial = text;
              setLiveCaption(text);
            }
          } else if (msg.event === "transcript.final") {
            const text = String(msg.text ?? "").trim();
            console.info("[voice] realtime final chars", text.length);
            if (text) rt.lastPartial = text;
            void finishRealtimeTurn(text || rt.lastPartial);
          } else if (msg.event === "vad.speech_start") {
            stopPlayback();
          } else if (msg.event === "error") {
            setVoiceErr(String(msg.message ?? "Realtime transcription error."));
            if (msg.is_fatal) void recoverRealtimeAudio(rt);
          }
        } catch {
          // Ignore non-JSON keepalive frames.
        }
      };

      ws.onerror = () => {
        if (rt.finished) return;
        if (ws.readyState === WebSocket.CONNECTING) {
          void fallbackToRest("Realtime connection failed — using recording mode instead.");
        }
      };
      ws.onclose = (ev) => {
        console.info("[voice] realtime ws close", ev.code, ev.reason || "");
        if (rt.finished) return;
        if (rt.awaitingFinal) {
          // The end timer will recover the captured PCM if the final event
          // never arrives.
          return;
        }
        // Unexpected drop mid-answer: transcribe the PCM we already captured
        // instead of sending a half sentence to the AI.
        void recoverRealtimeAudio(rt);
      };

      processor.onaudioprocess = (e) => {
        if (rt.finished || !voiceModeRef.current || rt.awaitingFinal) return;
        if (ws.readyState !== WebSocket.OPEN) return;
        const data = e.inputBuffer.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        const now = performance.now();
        if (now - rt.lastLevelAt > 120) {
          rt.lastLevelAt = now;
          setMicLevel(Math.min(100, Math.round(rms * 500)));
        }
        if (rms > 0.015) {
          rt.hasSpeech = true;
          rt.silenceStart = 0;
        } else if (rt.hasSpeech) {
          if (!rt.silenceStart) rt.silenceStart = now;
          // 1.8s gives people room to think mid-answer; tap Done to send sooner.
          if (now - rt.silenceStart > 1800) {
            stopRealtimeTurn();
            return;
          }
        }
        if (!rt.hasSpeech && now - rt.startedAt > 25_000) {
          cleanupRealtime();
          setVoiceState("idle");
          setVoiceErr("No sound was detected. Check the mic level below; if it is flat, pick the right microphone in your browser settings.");
          setVoiceMode(false);
          voiceModeRef.current = false;
          return;
        }
        if (now - rt.startedAt > 60_000) {
          stopRealtimeTurn();
          return;
        }
        try {
          const { base64, bytes } = pcm16Chunk(data, ctx.sampleRate);
          rt.pcmChunks.push(bytes);
          ws.send(JSON.stringify({ event: "audio_input", audio: base64 }));
        } catch {
          // The close handler will recover the buffered PCM.
        }
      };
    } catch (e) {
      startingRef.current = false;
      cleanupRealtime();
      setVoiceState("idle");
      const name = e instanceof DOMException ? e.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setMicState("denied");
        setVoiceErr(
          `The browser has blocked the microphone for ${location.origin}. Click the lock/site-settings icon → Microphone → Allow, then reload.`
        );
        setVoiceMode(false);
        voiceModeRef.current = false;
      } else {
        disableRealtimeConfig();
        setVoiceErr(e instanceof Error ? e.message : "Realtime voice unavailable; using recording mode.");
        if (voiceModeRef.current) await startListening();
      }
    } finally {
      startingRef.current = false;
    }
  }

  function stopRealtimeTurn() {
    const rt = realtimeRef.current;
    if (!rt || rt.finished || rt.awaitingFinal) return;
    rt.awaitingFinal = true;
    setRecording(false);
    setMicLevel(0);
    setVoiceState("transcribing");
    try { rt.ws.send(JSON.stringify({ event: "speech_end" })); } catch { /* noop */ }
    rt.endTimer = window.setTimeout(() => {
      if (!rt.finished) void recoverRealtimeAudio(rt);
    }, 4_000);
  }

  async function handleVoiceCommand(text: string): Promise<boolean> {
    const cmd = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cmd || cmd.split(" ").length > 6) return false;

    if (/^(repeat|repeat that|repeat the question|say that again|can you repeat|come again|phir se)$/.test(cmd)) {
      setVoiceErr("Repeating the question…");
      await replayLastAi();
      setVoiceErr(null);
      return true;
    }
    if (/^(skip|skip this|skip the question|next question|move on|next)$/.test(cmd)) {
      setVoiceErr(null);
      await send("Please skip that question and ask me the next one.");
      return true;
    }
    if (/^(pause|stop|stop listening|pause the interview|pause interview)$/.test(cmd)) {
      disableVoice();
      setVoiceErr("Voice paused. Click Start voice conversation to resume.");
      return true;
    }
    if (/^(clarify|explain|explain the question|i dont understand|can you clarify)$/.test(cmd)) {
      setVoiceErr(null);
      await send("Could you clarify the question for me?");
      return true;
    }
    return false;
  }

  async function finishRealtimeTurn(text?: string) {
    const rt = realtimeRef.current;
    if (!rt || rt.finished) return;
    const final = (text ?? rt.lastPartial).trim();
    console.info("[voice] final transcript chars", final.length);
    rt.finished = true;
    cleanupRealtime();
    setLiveCaption("");
    setVoiceState("idle");
    if (!final) {
      setVoiceErr("I didn't catch that — please try again.");
      if (voiceModeRef.current && mountedRef.current) {
        window.setTimeout(() => { if (mountedRef.current) void resumeListeningRef.current(); }, 600);
      }
      return;
    }
    setVoiceErr(null);
    if (await handleVoiceCommand(final)) {
      console.info("[voice] handled voice command");
      return;
    }
    await send(final);
  }

  function stopListening() {
    if (realtimeRef.current) {
      stopRealtimeTurn();
      return;
    }
    stopReasonRef.current = "manual";
    if (mediaRef.current && mediaRef.current.state !== "inactive") mediaRef.current.stop();
  }

  function cancelListening() {
    stopReasonRef.current = "cancel";
    if (mediaRef.current && mediaRef.current.state !== "inactive") mediaRef.current.stop();
    if (realtimeRef.current) cleanupRealtime();
  }

  async function enableVoice() {
    stopPlayback();
    cleanupRealtime();
    setVoiceErr(null);
    setVoiceMode(true);
    voiceModeRef.current = true;
    // Start the mic immediately. TTS must never gate the microphone: blocked
    // autoplay or a hung audio element previously prevented listening entirely.
    if (voiceRef.current?.realtimeUrl && !realtimeDisabledRef.current) {
      await startRealtimeListening();
    } else {
      await startListening();
    }
  }

  async function testMic() {
    setMicState("checking");
    setVoiceErr(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone API unavailable. Use a modern browser over HTTPS.");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setMicState("ready");
    } catch (e) {
      const name = e instanceof DOMException ? e.name : "";
      setMicState(name === "NotAllowedError" || name === "SecurityError" ? "denied" : "unsupported");
      setVoiceErr(e instanceof Error ? e.message : "Could not open the microphone.");
    }
  }

  async function replayLastAi() {
    // Read from a ref: realtime socket handlers may have been created before
    // the session history finished loading.
    const lastAi = [...msgsRef.current].reverse().find((m) => m.speaker === "ai" && m.message.trim())?.message;
    console.info("[voice] replay last ai chars", lastAi?.length ?? 0);
    if (!lastAi) return;
    cancelListening();
    stopPlayback();
    revealFullReply();
    await speak(lastAi);
    if (voiceModeRef.current && !doneRef.current) {
      window.setTimeout(() => { if (mountedRef.current) void resumeListeningRef.current(); }, 250);
    }
  }

  function disableVoice() {
    setVoiceMode(false);
    voiceModeRef.current = false;
    cancelListening();
    stopPlayback();
    revealFullReply();
    setVoiceErr(null);
  }

  async function interruptAndListen() {
    stopPlayback();
    revealFullReply();
    // Barge-in also cancels the LLM stream so listening can start immediately
    // instead of waiting for the rest of the reply to generate.
    streamAbortRef.current?.abort();
    sendSeqRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    if (!voiceModeRef.current) {
      setVoiceMode(true);
      voiceModeRef.current = true;
    }
    cancelListening();
    window.setTimeout(() => { if (mountedRef.current) void resumeListeningRef.current(); }, 250);
  }

  // Chooses the realtime WebSocket when configured, else the REST recorder.
  // Assigned during render so callbacks (send, replay, interrupt) always see
  // the latest voice configuration.
  resumeListeningRef.current = async () => {
    if (!voiceModeRef.current || doneRef.current || busyRef.current) return;
    if (voiceRef.current?.realtimeUrl && !realtimeDisabledRef.current) await startRealtimeListening();
    else await startListening();
  };

  async function start() {
    setErr(null);
    const res = await fetch(`/api/v1/interviews/${id}/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ consent }) });
    const j = await res.json();
    if (!j.success) { setErr(j.error?.message ?? "Could not start."); return; }
    setSessionId(j.data.sessionId);
    sessionIdRef.current = j.data.sessionId;
    if (j.data.voice) setVoice(j.data.voice as VoiceConfig);
    if (j.data.resumed) {
      const existing = await fetch(`/api/v1/interviews/sessions/${j.data.sessionId}/complete`).then((r) => r.json()).catch(() => null);
      const history = existing?.success
        ? (existing.data.transcripts ?? []).filter((t: any) => t.speaker !== "system").map((t: any) => ({ speaker: t.speaker, message: t.message }))
        : [];
      setMsgs(history.length ? history : [{ speaker: "ai", message: `Welcome back. Let's continue.\n\n${j.data.welcome}` }]);
      return;
    }
    setMsgs([{ speaker: "ai", message: `Welcome! I'm ${j.data.interviewerName ?? "your AI interviewer"}. Let's begin.\n\n${j.data.welcome}` }]);
  }

  async function finish() {
    if (!sessionId) return;
    setBusy(true);
    disableVoice();
    await fetch(`/api/v1/interviews/sessions/${sessionId}/complete`, { method: "POST" });
    setBusy(false);
    setDone(true);
    doneRef.current = true;
  }

  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  const voiceInterview = voice?.mode === "voice";
  const voiceAvailable = Boolean(voice?.enabled);
  const micLabel =
    micState === "ready" ? "Mic ready"
    : micState === "checking" ? "Checking mic…"
    : micState === "denied" ? "Mic blocked"
    : micState === "unsupported" ? "Mic unsupported"
    : micState === "insecure" ? "HTTPS required"
    : "Mic not tested";

  if (!sessionId) {
    return (
      <Card>
        <h1 className="text-xl font-semibold">AI Interview</h1>
        <p className="mt-1 text-sm text-muted-foreground">Adaptive questions based on your answers. Your responses are transcribed and evaluated with human review — never auto-decided.</p>
        <label className="mt-4 flex items-start gap-2 text-sm">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
          I consent to this AI interview, transcription and evaluation (required to begin).
        </label>
        {err && <div className="mt-2"><ErrorState message={err} /></div>}
        <Button className="mt-4 w-full" disabled={!consent} onClick={start}>Check mic & start</Button>
      </Card>
    );
  }

  if (done) {
    return <Card><p className="font-semibold">Interview complete — thank you!</p><p className="mt-1 text-sm text-muted-foreground">The hiring team will review your transcript and evaluation. You can close this page.</p></Card>;
  }

  return (
    <div>
      <Card>
        <div className="flex items-center justify-between text-sm">
          <p className="font-semibold">AI Interviewer</p>
          <p className="tabular-nums text-muted-foreground">{mm}:{ss}{recording ? " · ● recording" : ""}</p>
        </div>
        <div className="mt-3 max-h-[50vh] space-y-2 overflow-y-auto" aria-live="polite">
          {msgs.map((m, i) => {
            const isRevealing = m.speaker === "ai" && i === msgs.length - 1 && voiceMode && revealActive;
            const baseText = m.speaker === "ai" && voiceMode ? cleanForSpeech(m.message) : m.message;
            const shown = isRevealing
              ? baseText.split(/\s+/).filter(Boolean).slice(0, spokenWords).join(" ")
              : baseText;
            if (m.speaker === "ai" && !m.message) return null;
            return (
              <div key={i} className={`max-w-[85%] rounded-xl px-3 py-2 text-sm ${m.speaker === "ai" ? "bg-muted" : "ml-auto bg-primary text-primary-foreground"}`}>
                <p className="whitespace-pre-wrap">
                  {shown}
                  {isRevealing && <span className="ml-0.5 animate-pulse">▍</span>}
                </p>
              </div>
            );
          })}
          {liveCaption && (
            <div className="ml-auto max-w-[85%] rounded-xl bg-primary/70 px-3 py-2 text-sm text-primary-foreground">
              <p className="whitespace-pre-wrap">{liveCaption}<span className="ml-0.5 animate-pulse">▍</span></p>
              <p className="mt-1 text-[10px] uppercase tracking-wide opacity-80">live caption</p>
            </div>
          )}
          {busy && <p className="text-sm text-muted-foreground">AI is thinking…</p>}
          <div ref={bottomRef} />
        </div>

        {voiceInterview && (
          <div className="mt-3 rounded-xl border border-input bg-muted/30 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium">Voice interview</p>
                <p className="text-xs text-muted-foreground">
                  {voiceMode
                    ? realtimeActive
                      ? "Listening… your words appear live below as captions"
                      : VOICE_LABEL[voiceState]
                    : voiceAvailable
                      ? voice?.realtimeUrl
                        ? "Realtime streaming · live captions · early AI speech"
                        : `Hands-free conversation · ${voice?.providers.stt} STT → ${voice?.providers.tts === "passthrough" ? "browser" : voice?.providers.tts} TTS`
                      : "Voice is disabled on the server (no STT provider configured)."}
                </p>
                <p className={`mt-1 text-xs ${micState === "ready" ? "text-emerald-600" : micState === "denied" || micState === "unsupported" || micState === "insecure" ? "text-amber-600" : "text-muted-foreground"}`}>
                  {micLabel}
                  {embedded ? " · page is embedded — open it in a new tab" : ""}
                  {inAppBrowser ? " · in-app browser — open in Chrome/Safari for mic access" : ""}
                </p>
              </div>
              {voiceAvailable && (!voiceMode ? (
                <div className="flex flex-wrap gap-2">
                  <Button onClick={enableVoice}>🎙 Start voice conversation</Button>
                  <Button variant="secondary" onClick={replayLastAi} disabled={busy}>🔊 Play AI question</Button>
                  <Button variant="secondary" onClick={testMic} disabled={micState === "checking"}>Test mic</Button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" onClick={recording ? stopListening : interruptAndListen} disabled={voiceState === "connecting" || voiceState === "thinking" || voiceState === "transcribing"}>
                    {recording ? "✅ Done speaking" : voiceState === "connecting" ? "Connecting…" : "🎙 Speak / interrupt"}
                  </Button>
                  <Button variant="secondary" onClick={replayLastAi} disabled={recording || busy}>🔊 Play AI question</Button>
                  <Button variant="secondary" onClick={disableVoice}>Pause voice</Button>
                </div>
              ))}
            </div>
            {voiceMode && (
              <>
                <p className="mt-2 text-xs text-muted-foreground">
                  Read the question above (or tap <strong>Play AI question</strong>), then talk normally. Pause about 2 seconds to send automatically, or tap <strong>Done speaking</strong>. While Meera is speaking, just start talking to interrupt her.
                </p>
                <label className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={autoBargeIn}
                    onChange={(e) => {
                      setAutoBargeIn(e.target.checked);
                      autoBargeInRef.current = e.target.checked;
                      if (!e.target.checked) stopBargeMonitor();
                    }}
                  />
                  Interrupt Meera automatically when I start speaking
                </label>
                <div className="mt-2 flex items-center gap-2">
                  <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Mic</span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-border">
                    <div
                      className={`h-full rounded-full transition-[width] duration-100 ${micLevel > 4 ? "bg-emerald-500" : "bg-amber-400"}`}
                      style={{ width: `${micLevel}%` }}
                    />
                  </div>
                  <span className="w-8 text-right text-[10px] tabular-nums text-muted-foreground">{micLevel}%</span>
                </div>
              </>
            )}
            {voiceErr && <p className="mt-2 text-sm text-amber-600">{voiceErr}</p>}
          </div>
        )}

        <div className="mt-3 flex gap-2">
          <input className="input" placeholder="Type your answer…" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void send(); }} aria-label="Your response" />
          <Button disabled={busy || !input.trim()} onClick={() => void send()}>Send</Button>
        </div>
        <Button variant="secondary" className="mt-3 w-full" onClick={finish} disabled={busy}>Finish interview</Button>
      </Card>
    </div>
  );
}
