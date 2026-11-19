"use client";

import { useState } from "react";
import { useParams } from "next/navigation";
import { useApi, api } from "@/lib/client";
import { P } from "@/lib/db/json";
import { Card, PageHeader, Badge, Button, Skeleton, ErrorState, ScoreBar } from "@/components/ui/primitives";

export default function InterviewDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: iv, loading, error, reload } = useApi<any>(`/api/v1/interviews/${id}`);
  const [editOpen, setEditOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [form, setForm] = useState({ interviewerName: "", persona: "", voiceLanguage: "", voiceSpeaker: "" });

  if (loading) return <Skeleton className="h-40" />;
  if (error || !iv) return <ErrorState message={error ?? "Not found."} onRetry={reload} />;

  function openEdit() {
    setForm({
      interviewerName: iv.interviewerName ?? "",
      persona: iv.persona ?? "",
      voiceLanguage: iv.voiceLanguage ?? "",
      voiceSpeaker: iv.voiceSpeaker ?? "",
    });
    setSaveErr(null);
    setEditOpen(true);
  }

  async function save() {
    setSaving(true);
    setSaveErr(null);
    try {
      await api(`/api/v1/interviews/${id}`, {
        method: "PATCH",
        body: JSON.stringify({
          interviewerName: form.interviewerName || null,
          persona: form.persona || null,
          voiceLanguage: form.voiceLanguage || null,
          voiceSpeaker: form.voiceSpeaker || null,
        }),
      });
      setEditOpen(false);
      reload();
    } catch (e) {
      setSaveErr(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <PageHeader title={iv.title} subtitle={`${iv.mode} · ${iv.durationMin} min · candidate link: /candidate/interviews/${iv.id}`} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <p className="font-semibold">Questions</p>
          <ol className="mt-2 space-y-1 text-sm">
            {(iv.questions ?? []).map((q: any, i: number) => <li key={q.id}>{i + 1}. {q.prompt}</li>)}
            {!iv.questions?.length && <p className="text-muted-foreground">No pre-generated questions — the AI adapts live.</p>}
          </ol>
        </Card>
        <Card>
          <p className="font-semibold">Evaluation criteria</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {P<string[]>(iv.criteria, []).map((c: string) => <span key={c} className="badge bg-muted">{c}</span>)}
          </div>
        </Card>
        <Card className="lg:col-span-2">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-semibold">AI interviewer persona</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Appended to the audited system prompt. Fairness and safety rules cannot be overridden.
              </p>
            </div>
            <Button variant="secondary" onClick={openEdit}>{editOpen ? "Close" : "Edit persona"}</Button>
          </div>
          {!editOpen ? (
            <div className="mt-3 space-y-2 text-sm">
              <p><span className="text-muted-foreground">Name:</span> {iv.interviewerName || "AI interviewer"}</p>
              <p className="whitespace-pre-wrap"><span className="text-muted-foreground">Persona:</span> {iv.persona || "Default professional interviewer."}</p>
              <div className="flex flex-wrap gap-1.5 pt-1">
                <Badge tone="blue">{iv.mode}</Badge>
                {iv.mode === "voice" && <Badge>{iv.voiceLanguage || "en-IN"}</Badge>}
                {iv.mode === "voice" && <Badge>{iv.voiceSpeaker || "Sarvam default voice"}</Badge>}
              </div>
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              <input
                className="input"
                placeholder="Interviewer name (e.g. Meera)"
                value={form.interviewerName}
                onChange={(e) => setForm({ ...form, interviewerName: e.target.value })}
                aria-label="Interviewer name"
              />
              <textarea
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
                rows={5}
                placeholder="Persona / system prompt additions — role, tone, focus areas, interview style…"
                value={form.persona}
                onChange={(e) => setForm({ ...form, persona: e.target.value })}
                aria-label="Interviewer persona"
              />
              {iv.mode === "voice" && (
                <div className="grid gap-2 md:grid-cols-2">
                  <input className="input" placeholder="Language, e.g. en-IN or hi-IN" value={form.voiceLanguage} onChange={(e) => setForm({ ...form, voiceLanguage: e.target.value })} aria-label="Voice language" />
                  <input className="input" placeholder="Sarvam voice, e.g. shubh / simran_en_customer" value={form.voiceSpeaker} onChange={(e) => setForm({ ...form, voiceSpeaker: e.target.value })} aria-label="Voice speaker" />
                </div>
              )}
              {saveErr && <ErrorState message={saveErr} />}
              <div className="flex gap-2">
                <Button disabled={saving} onClick={save}>{saving ? "Saving…" : "Save persona"}</Button>
                <Button variant="secondary" disabled={saving} onClick={() => setEditOpen(false)}>Cancel</Button>
              </div>
            </div>
          )}
        </Card>
      </div>
      <h2 className="mb-2 mt-6 text-lg font-semibold">Sessions & scorecards</h2>
      <div className="space-y-2">
        {(iv.sessions ?? []).map((s: any) => (
          <Card key={s.id}>
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium">Session {s.id.slice(0, 8)} · {s.status} · {new Date(s.createdAt).toLocaleString()}</p>
              <a className="text-sm underline" href={`/api/v1/interviews/sessions/${s.id}/complete`}>View JSON</a>
            </div>
            <div className="mt-2 space-y-1">
              {(s.evaluations ?? []).map((e: any) => (
                <div key={e.id} className="text-sm">
                  <div className="flex justify-between"><span>{e.criterion}</span><Badge>{e.score}</Badge></div>
                  <ScoreBar score={e.score} className="mt-1 max-w-md" />
                  <p className="mt-0.5 text-xs text-muted-foreground">“{(e.evidence ?? "").slice(0, 200)}” · confidence {e.confidence}</p>
                </div>
              ))}
              {!s.evaluations?.length && <p className="text-sm text-muted-foreground">Not evaluated yet — complete the session from the candidate link.</p>}
            </div>
          </Card>
        ))}
        {!iv.sessions?.length && <p className="text-sm text-muted-foreground">No sessions yet.</p>}
      </div>
    </div>
  );
}
