import { describe, expect, it } from 'vitest';
import { isAllowedEndpointUrl } from './models.js';

describe('model endpoint base URL (RUN-007)', () => {
  it('accepts https anywhere and plain http on loopback only', () => {
    for (const u of [
      'https://api.example.com/v1',
      'https://llm.internal:8443',
      'http://127.0.0.1:11434/v1',
      'http://localhost:8000/v1',
      'http://[::1]:8080/v1',
    ])
      expect(isAllowedEndpointUrl(u), u).toBe(true);
  });
  it('rejects remote http, other schemes, credentials, query and fragment', () => {
    for (const u of [
      'http://api.example.com/v1',
      'http://10.0.0.5:11434/v1',
      'http://127.0.0.1.nip.io/v1',
      'ftp://example.com',
      'https://user:pw@example.com/v1',
      'https://example.com/v1?key=x',
      'https://example.com/v1#x',
      'not a url',
    ])
      expect(isAllowedEndpointUrl(u), u).toBe(false);
  });
});
