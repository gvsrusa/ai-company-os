import { describe, expect, it } from 'vitest';
import { CursorCodec } from './cursor.js';

const codec = new CursorCodec('k'.repeat(32));
const pos = { ts: '2026-11-16 20:00:00.123456+00', id: '7a9b96c0-54fa-4389-bd52-41e2663fa9e7' };

describe('CursorCodec', () => {
  it('accepts an existing signed Node cursor and emits the same bytes', () => {
    const token =
      'eyJ0cyI6IjIwMjYtMTEtMTYgMjA6MDA6MDAuMTIzNDU2KzAwIiwiaWQiOiI3YTliOTZjMC01NGZhLTQzODktYmQ1Mi00MWUyNjYzZmE5ZTcifQ.CThj6f7G4NDmxU2acLzdDRTzSY4zr4HoRlv-fTPCPG0';
    expect(codec.decode('companies:t1', token)).toEqual(pos);
    expect(codec.encode('companies:t1', pos)).toBe(token);
  });
  it('round-trips within the same scope', () => {
    expect(codec.decode('companies:t1', codec.encode('companies:t1', pos))).toEqual(pos);
  });
  it('rejects a cursor replayed in another scope', () => {
    expect(() => codec.decode('companies:t2', codec.encode('companies:t1', pos))).toThrow(
      /invalid/,
    );
  });
  it('rejects a tampered payload', () => {
    const [, tag] = codec.encode('s', pos).split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...pos, id: '00000000-0000-4000-8000-000000000000' }),
    ).toString('base64url');
    expect(() => codec.decode('s', `${forged}.${tag}`)).toThrow(/invalid/);
  });
  it('rejects garbage and cursors signed with another key', () => {
    expect(() => codec.decode('s', 'garbage')).toThrow(/invalid/);
    expect(() => codec.decode('s', new CursorCodec('x'.repeat(32)).encode('s', pos))).toThrow(
      /invalid/,
    );
  });
});
