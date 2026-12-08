'use client';

import { useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  SESSION_BODY_MAX,
  declaredEssence,
  type SessionMedia,
  type SessionMediaList,
  type SessionMediaPreview,
  type SessionMediaTranscription,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import {
  disposeMediaAction,
  listMediaAction,
  previewMediaAction,
  sendMediaAction,
  stageMediaAction,
  transcribeMediaAction,
  type MediaResult,
} from './actions';
import { bytes, destinationText, duration, recorderType, refusal, stateLabel } from './model';

// ponytail: recordings stop at one minute so Opus stays under the 512 KiB intake limit.
const RECORD_MAX_MS = 60_000;

/**
 * Cowork 14g (ADR-0245): images and audio in a session. A person attaches a file or, after
 * opting in, records from their microphone; the item stays theirs alone until they review where
 * it goes (destination, audience, charge, retention, and what is unavailable and why) and send
 * it with a message. Transcription is a separate reviewed effect and is offered only when a
 * qualified speech backend exists; a transcript is a draft until the person sends their text.
 * Discarding or revoking removes the bytes and leaves a receipt. The page keys this by person
 * and session, so nobody else's staged media is ever held here.
 */
export function SessionMediaPane({
  tenantId,
  companyId,
  sessionId,
  revision,
  initial,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  revision: number;
  initial: SessionMediaList;
}) {
  const id = useId();
  const router = useRouter();
  const [list, setList] = useState<SessionMediaList | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const [busy, setBusy] = useState(false);
  const [privacy, setPrivacy] = useState<'standard' | 'privateOnly'>('standard');
  const [optIn, setOptIn] = useState(false);
  const [recording, setRecording] = useState(false);
  const [micRefused, setMicRefused] = useState(false);
  const [reviews, setReviews] = useState<Record<string, SessionMediaPreview>>({});
  const [captions, setCaptions] = useState<Record<string, string>>({});
  const [attempts, setAttempts] = useState<Record<string, SessionMediaTranscription>>({});
  const [removing, setRemoving] = useState<string | null>(null);
  const sendIds = useRef<Record<string, string>>({});
  const recorder = useRef<MediaRecorder | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const content = (m: SessionMedia) =>
    `/t/${tenantId}/c/${companyId}/cowork/sessions/media/content/${sessionId}/${m.id}`;
  const replace = (m: SessionMedia) =>
    setList((l) =>
      l
        ? {
            ...l,
            items: l.items.some((x) => x.id === m.id)
              ? l.items.map((x) => (x.id === m.id ? m : x))
              : [...l.items, m],
          }
        : l,
    );
  const forget = (mediaId: string) => setReviews(({ [mediaId]: _, ...rest }) => rest);

  /** Runs one call; on lost access the pane empties rather than keep showing what is gone. */
  async function run<T>(call: () => Promise<MediaResult<T>>, fallback: string): Promise<T | null> {
    setBusy(true);
    setError(null);
    try {
      const r = await call();
      if (r.ok) return r.data;
      if (r.status === 404 && r.code !== 'session_media_disposed') {
        setList(null);
        setError('You no longer have access to media in this session.');
      } else setError(refusal(r.code, r.error || fallback));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function stage(file: File, source: 'file' | 'recording') {
    const fd = new FormData();
    fd.set('file', file);
    fd.set('source', source);
    if (source === 'recording') fd.set('recordingOptIn', 'on');
    fd.set('privacyClass', privacy);
    fd.set('clientUploadId', crypto.randomUUID());
    const m = await run(() => stageMediaAction(tenantId, sessionId, fd), 'Nothing was stored.');
    if (m) {
      replace(m);
      setSaid(`${m.fileName ?? 'Recording'} attached. Only you can see it until you send it.`);
    }
  }

  async function record() {
    if (recording) return recorder.current?.stop();
    const type = recorderType((t) => MediaRecorder.isTypeSupported(t));
    if (!type) {
      setMicRefused(true);
      return setError('This browser cannot record a format we can check. Choose an audio file.');
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setMicRefused(true);
      setError('Microphone access was refused. Choose an audio file instead.');
      fileInput.current?.focus();
      return;
    }
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream, { mimeType: type });
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      setRecording(false);
      const base = declaredEssence(type);
      void stage(new File(chunks, 'recording', { type: base }), 'recording');
    };
    recorder.current = rec;
    rec.start();
    setRecording(true);
    setSaid('Recording. Press Stop recording to finish.');
    setTimeout(() => rec.state === 'recording' && rec.stop(), RECORD_MAX_MS);
  }

  async function review(m: SessionMedia) {
    const p = await run(() => previewMediaAction(tenantId, sessionId, m.id), 'Not reviewed.');
    if (p) {
      replace(p.media);
      setReviews((r) => ({ ...r, [m.id]: p }));
      setSaid('Review where it goes below.');
    }
  }

  async function send(m: SessionMedia, p: SessionMediaPreview) {
    sendIds.current[m.id] ??= crypto.randomUUID();
    setBusy(true);
    setError(null);
    const r = await sendMediaAction(tenantId, sessionId, m.id, {
      clientMessageId: sendIds.current[m.id],
      expectedRevision: revision,
      body: captions[m.id] ?? '',
      consentDigest: p.send.consentDigest,
    });
    setBusy(false);
    if (r.ok) {
      replace(r.data.media);
      forget(m.id);
      setSaid('Sent to this session.');
      router.refresh();
      return;
    }
    setError(refusal(r.code, r.error));
    if (r.code === 'session_media_consent_stale') forget(m.id);
    if (r.code === 'precondition_failed') {
      sendIds.current = { ...sendIds.current, [m.id]: crypto.randomUUID() };
      router.refresh();
    }
    if (r.status === 404 || r.status === 410) await refresh();
  }

  async function transcribe(m: SessionMedia, p: SessionMediaPreview) {
    const t = await run(
      () =>
        transcribeMediaAction(tenantId, sessionId, m.id, {
          clientAttemptId: crypto.randomUUID(),
          consentDigest: p.transcription.consentDigest,
        }),
      'Nothing was transcribed.',
    );
    if (t) setAttempts((a) => ({ ...a, [m.id]: t }));
  }

  async function dispose(m: SessionMedia) {
    const d = await run(
      () => disposeMediaAction(tenantId, sessionId, m.id, m.revision),
      'Nothing was removed.',
    );
    setRemoving(null);
    if (d) {
      replace(d.media);
      forget(m.id);
      setSaid(m.state === 'sent' ? 'Removed from the session.' : 'Discarded.');
      if (m.state === 'sent') router.refresh();
    } else await refresh();
  }

  async function refresh() {
    const l = await listMediaAction(tenantId, sessionId);
    if (l.ok) setList(l.data);
    else if (l.status === 404 || l.status === 403) setList(null);
  }

  if (!list)
    return (
      <p className="notice m-0" role="status">
        {error ?? 'You no longer have access to media in this session.'}
      </p>
    );

  return (
    <div className="grid gap-3">
      <p className="sr-only" role="status" aria-live="polite">
        {said}
      </p>
      <p className="m-0 max-w-[80ch] text-sm text-muted-foreground">
        Attach an image or audio (up to {bytes(list.limits.bytesMax)}). Only you see it until you
        send it; unsent items are removed after {list.limits.stagingHours} hours.
      </p>
      {error && (
        <p className="notice error m-0" role="alert">
          {error}
        </p>
      )}
      {list.canSend ? (
        <fieldset className="grid gap-2 border-0 p-0" disabled={busy}>
          <legend className="sr-only">Add media</legend>
          <div className="field">
            <label htmlFor={`${id}-privacy`}>Privacy</label>
            <select
              id={`${id}-privacy`}
              value={privacy}
              onChange={(e) =>
                setPrivacy(e.target.value === 'privateOnly' ? 'privateOnly' : 'standard')
              }
            >
              <option value="standard">Standard</option>
              <option value="privateOnly">Private only (never sent to a cloud service)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-file`}>Choose an image or audio file</label>
            <input
              ref={fileInput}
              id={`${id}-file`}
              type="file"
              accept={list.limits.types.join(',')}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void stage(f, 'file');
              }}
            />
          </div>
          {!micRefused && (
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={optIn}
                  disabled={recording}
                  onChange={(e) => setOptIn(e.target.checked)}
                />
                Let this page record from my microphone
              </label>
              <Button
                type="button"
                size="sm"
                variant={recording ? 'destructive' : 'outline'}
                disabled={!optIn}
                aria-pressed={recording}
                onClick={() => void record()}
              >
                {recording ? 'Stop recording' : 'Record audio'}
              </Button>
            </div>
          )}
        </fieldset>
      ) : (
        <p className="m-0 text-sm text-muted-foreground">
          Your role can view attachments here but not add them.
        </p>
      )}
      {list.items.length === 0 ? (
        <p className="m-0 text-muted-foreground">No images or audio yet.</p>
      ) : (
        <ul className="m-0 grid list-none gap-3 p-0" aria-label="Images and audio">
          {list.items.map((m) => {
            const p = reviews[m.id];
            const t = attempts[m.id];
            const live = m.state === 'staged' || m.state === 'sent';
            const name = m.fileName ?? (m.source === 'recording' ? 'Recording' : m.modality);
            return (
              <li key={m.id} className="grid gap-2 border-l-2 border-border pl-3">
                <p className="m-0 text-sm [overflow-wrap:anywhere]">
                  <span className="font-medium">{name}</span>{' '}
                  <span className="text-muted-foreground">
                    · {m.sniffedType} · {bytes(m.byteSize)}
                    {m.dimensions && ` · ${m.dimensions.width}×${m.dimensions.height}`}
                    {duration(m.durationMs) && ` · ${duration(m.durationMs)}`}
                    {m.privacyClass === 'privateOnly' && ' · private only'}
                  </span>
                </p>
                <p className="m-0 text-xs text-muted-foreground">{stateLabel(m)}</p>
                {live &&
                  (m.modality === 'image' ? (
                    // eslint-disable-next-line @next/next/no-img-element -- exact bytes via the BFF, never optimized or cached
                    <img
                      src={content(m)}
                      alt={`Attached image ${name}`}
                      className="max-h-48 max-w-full justify-self-start rounded-md border border-border object-contain"
                    />
                  ) : (
                    <audio controls preload="none" src={content(m)} aria-label={`Audio ${name}`} />
                  ))}
                {m.disposal && (
                  <p className="m-0 text-xs text-muted-foreground">
                    Receipt: {bytes(m.disposal.byteSize)} removed
                    {m.disposal.bytesRemoved ? ', no copy left here' : ''}
                    {m.disposal.attemptsClosed > 0 &&
                      `, ${m.disposal.attemptsClosed} transcription closed`}{' '}
                    ·{' '}
                    <time dateTime={m.disposal.disposedAt}>
                      {new Date(m.disposal.disposedAt).toLocaleString()}
                    </time>
                  </p>
                )}
                {p && m.state === 'staged' && (
                  <section
                    aria-labelledby={`${id}-${m.id}-where`}
                    className="grid gap-2 border-l-2 border-primary pl-3 text-sm"
                  >
                    <h3 id={`${id}-${m.id}-where`} className="m-0 text-sm font-semibold">
                      Where it goes
                    </h3>
                    <p className="m-0">{destinationText(p.send.destination)}</p>
                    {p.send.alternatives.length > 0 && (
                      <ul className="m-0 grid gap-1 pl-4 text-muted-foreground">
                        {p.send.alternatives.map((a) => (
                          <li key={a.kind}>{destinationText(a)}</li>
                        ))}
                      </ul>
                    )}
                    <div className="field">
                      <label htmlFor={`${id}-${m.id}-caption`}>Message to send with it</label>
                      <textarea
                        id={`${id}-${m.id}-caption`}
                        value={captions[m.id] ?? ''}
                        maxLength={SESSION_BODY_MAX}
                        onChange={(e) => setCaptions((c) => ({ ...c, [m.id]: e.target.value }))}
                      />
                    </div>
                    <p className="m-0" id={`${id}-${m.id}-tx`}>
                      {destinationText(p.transcription.destination)}
                    </p>
                    {t && (
                      <p className="m-0 text-muted-foreground" role="status">
                        Transcription {t.state}
                        {t.reason ? `: ${t.reason}` : '.'}
                      </p>
                    )}
                    {t?.transcript && (
                      <div className="field">
                        <label htmlFor={`${id}-${m.id}-draft`}>
                          Transcript (draft until you send it)
                        </label>
                        <textarea id={`${id}-${m.id}-draft`} readOnly value={t.transcript.text} />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="justify-self-start"
                          onClick={() =>
                            setCaptions((c) => ({ ...c, [m.id]: t.transcript?.text ?? '' }))
                          }
                        >
                          Use as message
                        </Button>
                      </div>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || !p.send.available || !(captions[m.id] ?? '').trim()}
                        onClick={() => void send(m, p)}
                      >
                        Send to this session
                      </Button>
                      {m.modality === 'audio' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy || !p.transcription.available}
                          aria-describedby={`${id}-${m.id}-tx`}
                          onClick={() => void transcribe(m, p)}
                        >
                          Transcribe
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => forget(m.id)}
                      >
                        Not now
                      </Button>
                    </div>
                  </section>
                )}
                {live && (m.canSend || m.canDispose) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {m.canSend && m.state === 'staged' && !p && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy}
                        onClick={() => void review(m)}
                      >
                        Review where it goes
                      </Button>
                    )}
                    {m.canDispose &&
                      (removing === m.id ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            disabled={busy}
                            onClick={() => void dispose(m)}
                          >
                            {m.state === 'sent' ? 'Remove for everyone' : 'Discard it'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => setRemoving(null)}
                          >
                            Keep it
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => setRemoving(m.id)}
                        >
                          {m.state === 'sent' ? 'Remove from session' : 'Discard'}
                        </Button>
                      ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
