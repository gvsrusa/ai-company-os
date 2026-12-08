import type { SessionMedia, SessionMediaDestination } from '@aicos/contracts';
import { usd } from '../turn-model';

/** Cowork 14g: pure helpers for the session media pane (no I/O). */

export function bytes(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KiB`;
}

export function duration(ms: number | null): string | null {
  if (ms === null) return null;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** What the item is now, in words, for its card. */
export function stateLabel(m: SessionMedia): string {
  switch (m.state) {
    case 'staged':
      return 'Only you can see this. Not sent.';
    case 'sent':
      return 'Sent to this session.';
    case 'discarded':
      return 'Discarded. Its bytes are gone.';
    case 'expired':
      return 'Removed after the staging deadline. Its bytes are gone.';
    case 'revoked':
      return 'Removed from this session. Its bytes are gone.';
  }
}

const KIND = { session: 'This session', model: 'A model', transcription: 'Transcription' } as const;

/** One line naming where the bytes would go and on what terms. */
export function destinationText(d: SessionMediaDestination): string {
  if (d.state !== 'available') return `${KIND[d.kind]}: ${d.reason ?? 'not available.'}`;
  const parts = [`${KIND[d.kind]}${d.destination ? ` (${d.destination})` : ''}`];
  if (d.audience !== null)
    parts.push(`${d.audience} ${d.audience === 1 ? 'person' : 'people'} can read it`);
  if (d.estimateMicros !== null) parts.push(`charge ${usd(d.estimateMicros)}`);
  if (d.retention) parts.push(d.retention);
  return parts.join(' · ');
}

/** The person-facing message for a refused call, keyed by the stable problem code. */
export function refusal(code: string | null, fallback: string): string {
  switch (code) {
    case 'session_media_too_large':
      return 'This file is too large. Choose a smaller one.';
    case 'session_media_unsupported':
      return 'This kind of file cannot be attached. Use PNG, JPEG, WebP, GIF, WAV, Ogg, WebM, MP3 or M4A.';
    case 'session_media_type_mismatch':
      return 'The file is not what its name or type says. Nothing was stored.';
    case 'session_media_consent_stale':
      return 'Where it goes changed since you reviewed it. Review it again; nothing was sent.';
    case 'precondition_failed':
      return 'The session changed. Refresh to see the latest; your message text is kept.';
    case 'session_media_already_sent':
      return 'This was already sent.';
    case 'session_media_disposed':
      return 'This was removed and its bytes are gone.';
    default:
      return fallback;
  }
}

/** A recorder format the API can verify, in preference order; null when none is supported. */
export function recorderType(supported: (type: string) => boolean): string | null {
  return ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find(supported) ?? null;
}
