import { describe, expect, it } from 'vitest';
import type { SessionMediaDestination } from '@aicos/contracts';
import { bytes, destinationText, duration, recorderType, refusal } from './model';

const dest = (over: Partial<SessionMediaDestination>): SessionMediaDestination => ({
  kind: 'session',
  state: 'available',
  code: null,
  reason: null,
  location: 'platform',
  destination: 'platform',
  model: null,
  audience: 2,
  estimateMicros: 0,
  capMicros: 0,
  retention: 'Kept with the session',
  cloudFallback: 'notApplicable',
  ...over,
});

describe('session media model', () => {
  it('formats sizes and durations', () => {
    expect(bytes(900)).toBe('900 B');
    expect(bytes(2048)).toBe('2.0 KiB');
    expect(bytes(512 * 1024)).toBe('512 KiB');
    expect(duration(null)).toBeNull();
    expect(duration(65_400)).toBe('1:05');
  });

  it('names the destination, audience, charge and retention, or why it is unavailable', () => {
    const t = destinationText(dest({}));
    expect(t).toContain('This session (platform)');
    expect(t).toContain('2 people can read it');
    expect(t).toContain('Kept with the session');
    expect(
      destinationText(
        dest({ kind: 'transcription', state: 'unavailable', reason: 'No speech backend.' }),
      ),
    ).toBe('Transcription: No speech backend.');
  });

  it('maps refusal codes and falls back to the server detail', () => {
    expect(refusal('session_media_consent_stale', 'x')).toMatch(/Review it again/);
    expect(refusal('precondition_failed', 'x')).toMatch(/text is kept/);
    expect(refusal('something_else', 'server said')).toBe('server said');
  });

  it('picks the first recorder format the browser supports, or none', () => {
    expect(recorderType((t) => t.startsWith('audio/ogg'))).toBe('audio/ogg;codecs=opus');
    expect(recorderType(() => false)).toBeNull();
  });
});
