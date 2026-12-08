import { describe, expect, it } from 'vitest';
import { chatName, deliveryLabel, qrPath, remainsText, secondsLeft } from './model';
import { qrCells } from './qr';

const counts = (o: Partial<Record<string, number>> = {}) => ({
  deliveries: {
    delivered: 0,
    pending: 0,
    unknown: 0,
    rejected: 0,
    fenced: 0,
    inFlightAtDisconnect: 0,
    ...o,
  },
});

describe('Cowork 20 channels model', () => {
  it('only a provider-confirmed send reads delivered', () => {
    expect(deliveryLabel({ state: 'delivered', reason: null }).text).toMatch(/^Delivered/);
    for (const state of ['queued', 'sending', 'unknown', 'rejected', 'fenced'] as const)
      expect(deliveryLabel({ state, reason: null }).text).not.toMatch(/^Delivered/);
    expect(deliveryLabel({ state: 'unknown', reason: 'ambiguous_delivery' }).text).toContain(
      'may or may not',
    );
    expect(deliveryLabel({ state: 'queued', reason: 'rate_limited' }).text).toContain('slow down');
  });

  it('says which copies stay with Telegram', () => {
    expect(remainsText(counts())).toBe('No message was delivered to this chat.');
    expect(remainsText(counts({ delivered: 3, pending: 1 }))).toBe(
      '3 delivered messages stay in the Telegram chat; disconnecting does not remove them. 1 queued message(s) will not be sent.',
    );
  });

  it('names a chat by handle, else by id', () => {
    expect(chatName({ userId: 5, chatId: 5, display: '@ann' })).toBe('@ann');
    expect(chatName({ userId: 5, chatId: 5, display: null })).toBe('Telegram user 5');
  });

  it('counts down to zero', () => {
    expect(secondsLeft('2026-12-08T00:01:00.000Z', Date.parse('2026-12-08T00:00:00.000Z'))).toBe(
      60,
    );
    expect(secondsLeft('2026-12-08T00:00:00.000Z', Date.parse('2026-12-08T00:01:00.000Z'))).toBe(0);
  });

  it('encodes a handoff URL as a square QR symbol with finder patterns', () => {
    const cells = qrCells(
      'http://localhost:3000/t/0b7f6a2e-1111-4222-8333-444455556666/handoff/' + 'a'.repeat(43),
    );
    const n = cells.length;
    expect(n).toBeGreaterThanOrEqual(21);
    expect((n - 17) % 4).toBe(0);
    expect(cells.every((row) => row.length === n)).toBe(true);
    // Each finder pattern: a dark 7x7 ring around a light ring around a dark 3x3 core.
    for (const [r0, c0] of [
      [0, 0],
      [0, n - 7],
      [n - 7, 0],
    ] as const) {
      expect(cells[r0]![c0]).toBe(true);
      expect(cells[r0 + 1]![c0 + 1]).toBe(false);
      expect(cells[r0 + 3]![c0 + 3]).toBe(true);
    }
    expect(qrPath([[true, false]], 4)).toBe('M4 4h1v1h-1z');
  });
});
