import { describe, expect, it } from 'vitest';
import {
  allowLoopbackModelEndpoints,
  isAllowedEndpointUrl,
  isLoopbackEndpointUrl,
} from './models.js';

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
      // Text the URL parser would normalize but the database CHECK refuses: 400, never 500.
      'http://LOCALHOST:8000/v1',
      'HTTPS://example.com/v1',
      'https://example.com/v 1',
    ])
      expect(isAllowedEndpointUrl(u), u).toBe(false);
  });
});

describe('ALLOW_LOOPBACK_MODEL_ENDPOINTS', () => {
  it('defaults on only for NODE_ENV development or test (unset is production); explicit values win', () => {
    expect(allowLoopbackModelEndpoints({})).toBe(false);
    expect(allowLoopbackModelEndpoints({ NODE_ENV: '' })).toBe(false);
    expect(allowLoopbackModelEndpoints({ NODE_ENV: 'staging' })).toBe(false);
    expect(allowLoopbackModelEndpoints({ NODE_ENV: 'test' })).toBe(true);
    expect(allowLoopbackModelEndpoints({ NODE_ENV: 'development' })).toBe(true);
    expect(allowLoopbackModelEndpoints({ NODE_ENV: 'production' })).toBe(false);
    expect(
      allowLoopbackModelEndpoints({ NODE_ENV: 'test', ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'false' }),
    ).toBe(false);
    expect(
      allowLoopbackModelEndpoints({
        NODE_ENV: 'production',
        ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
      }),
    ).toBe(true);
    expect(allowLoopbackModelEndpoints({ ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'false' })).toBe(false);
    expect(() => allowLoopbackModelEndpoints({ ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'yes' })).toThrow();
  });
  it('recognises loopback endpoints', () => {
    expect(isLoopbackEndpointUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackEndpointUrl('https://api.example.com/v1')).toBe(false);
  });
  it('treats https to a loopback host as loopback too', () => {
    for (const u of [
      'https://localhost/v1',
      'https://localhost:8443/v1',
      'https://127.0.0.1:11434/v1',
      'https://[::1]:8080/v1',
      'https://LOCALHOST/v1',
    ])
      expect(isLoopbackEndpointUrl(u), u).toBe(true);
    for (const u of ['https://localhost.example.com/v1', 'https://127.0.0.1.nip.io/v1'])
      expect(isLoopbackEndpointUrl(u), u).toBe(false);
  });
});
